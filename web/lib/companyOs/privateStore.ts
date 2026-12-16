import "server-only";
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { getPgPool } from "@/lib/postgres";
import { describePermission } from "@/lib/publicPermissions";
import { normalizePublicKeyPem } from "./publisherKeys";
import { isPublicSlot, type PublicSlot } from "@/lib/publicCatalogData";
import type { BundleImage } from "./bundleImages";
import { applyDueSubscriptionDates, subscriptionAccess } from "./subscriptionOrders.mjs";
import { boxPlanView, currentMonth } from "./boxPlans.mjs";
import { aiManaged, enableLedger, ledgerView, topUpByBox, topUpOffer } from "./aiAllowance.mjs";
import { openRouterKeys } from "./openrouterKeys.mjs";

/**
 * The private store (T6b): Old School's catalog of governed AI workers, installable on
 * enrolled Truchsess appliances only.
 *
 * Nothing here reaches the chain, the fee module, the router or an escrow contract: the
 * store is fiat through the configured billing provider (Polar by default, Stripe as the
 * second implementation; T6b.1), monthly, per function bundle. The state machine below is
 * provider-neutral; provider objects are opaque ids next to it. tests/company-os-frozen-boundaries
 * pins the first point.
 */

export type Queryable = Pick<PoolClient, "query">;
const db = (client?: Queryable): Queryable => client ?? getPgPool();

export class StoreError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

export function hashEnrolmentCode(code: string): string {
  return createHash("sha256").update(code.trim()).digest("hex");
}

export function generateEnrolmentCode(): string {
  // Upper-case letters and digits without 0, O, 1, I: readable, typed once by the CEO.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const groups: string[] = [];
  for (let g = 0; g < 4; g += 1) {
    let group = "";
    for (let i = 0; i < 5; i += 1) group += alphabet[randomInt(alphabet.length)];
    groups.push(group);
  }
  return `TRS-${groups.join("-")}`;
}

// --- publishers --------------------------------------------------------------------------

export async function enrolPublisher(input: { publicKeyPem: string; publisherId: string; name: string }, client?: Queryable) {
  const { pem, keyId } = normalizePublicKeyPem(input.publicKeyPem);
  await db(client).query(
    "INSERT INTO company_os_publishers(key_id,public_key,status,publisher_id,name) VALUES($1,$2,'active',$3,$4) ON CONFLICT(key_id) DO UPDATE SET public_key=EXCLUDED.public_key,status='active',publisher_id=EXCLUDED.publisher_id,name=EXCLUDED.name",
    [keyId, pem, input.publisherId, input.name],
  );
  return { keyId, publisherId: input.publisherId, name: input.name };
}

export async function activePublishers(client?: Queryable) {
  const r = await db(client).query("SELECT key_id,public_key,publisher_id,name FROM company_os_publishers WHERE status='active' ORDER BY key_id");
  return r.rows.map((row) => ({ keyId: row.key_id as string, publicKeyPem: row.public_key as string, publisherId: (row.publisher_id as string | null) ?? "unknown", name: (row.name as string | null) ?? "unknown" }));
}

// --- enrolment -----------------------------------------------------------------------------

export async function issueEnrolmentCode(input: { tenantId?: string; label: string; createdBy: string; expiresInDays?: number; ownerEmail?: string | null }, client?: Queryable) {
  const code = generateEnrolmentCode();
  const tenantId = input.tenantId ?? randomUUID();
  const days = input.expiresInDays ?? 14;
  const email = input.ownerEmail?.trim() || null;
  if (email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StoreError("owner_email_invalid", 400);
  await db(client).query(
    "INSERT INTO company_os_enrolment_codes(code_hash,tenant_id,label,created_by,expires_at,owner_email) VALUES($1,$2,$3,$4,now()+($5::text||' days')::interval,$6)",
    [hashEnrolmentCode(code), tenantId, input.label, input.createdBy, String(days), email],
  );
  return { code, tenantId, label: input.label, expiresInDays: days, ownerEmail: email };
}

export type EnrolmentResult = {
  tenantId: string;
  instanceId: string;
  keyId: string;
  label: string;
  enrolledAt: string;
};

/**
 * Redeem a one-time enrolment code with the appliance's public key.
 *
 * The code is compared by hash in constant time; a wrong, used or expired code yields the
 * same refusal. The key id is derived from the key, never taken from the appliance.
 */
export async function redeemEnrolmentCode(input: { code: string; appliancePublicKeyPem: string; label?: string }, client?: Queryable): Promise<EnrolmentResult> {
  const { pem, keyId } = normalizePublicKeyPem(input.appliancePublicKeyPem);
  const hash = hashEnrolmentCode(input.code);
  const r = await db(client).query("SELECT code_hash,tenant_id,label,expires_at,used_at FROM company_os_enrolment_codes WHERE code_hash=$1", [hash]);
  const row = r.rows[0];
  const supplied = Buffer.from(hash, "hex");
  const stored = Buffer.from((row?.code_hash as string | undefined) ?? "0".repeat(64), "hex");
  const matches = stored.length === supplied.length && timingSafeEqual(stored, supplied);
  if (!row || !matches || row.used_at || new Date(row.expires_at as string).getTime() < Date.now()) throw new StoreError("enrolment_code_refused", 403);
  const instanceId = randomUUID();
  const label = (input.label?.trim() || (row.label as string)).slice(0, 120);
  const now = new Date().toISOString();
  const claimed = await db(client).query(
    "UPDATE company_os_enrolment_codes SET used_at=now(),instance_id=$2,key_id=$3 WHERE code_hash=$1 AND used_at IS NULL RETURNING tenant_id",
    [hash, instanceId, keyId],
  );
  if (!claimed.rowCount) throw new StoreError("enrolment_code_refused", 403);
  await db(client).query(
    "INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,$3,$4,$5,now())",
    [row.tenant_id, instanceId, keyId, pem, label],
  );
  return { tenantId: row.tenant_id as string, instanceId, keyId, label, enrolledAt: now };
}

export async function touchLastContact(tenantId: string, instanceId: string, keyId: string, client?: Queryable) {
  await db(client).query("UPDATE company_os_instance_keys SET last_contact_at=now() WHERE tenant_id=$1 AND instance_id=$2 AND key_id=$3", [tenantId, instanceId, keyId]);
}

// --- bundles -------------------------------------------------------------------------------

const POLAR_PRODUCT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BundleRow = { id: string; name: string; description: string; stripe_price_id: string | null; polar_product_id: string | null; monthly_price_cents: number; currency: string; sold_by_order?: boolean | null };

export function billingBundle(row: BundleRow) {
  return { id: row.id, name: row.name, polarProductId: row.polar_product_id ?? null, stripePriceId: row.stripe_price_id ?? null, monthlyPriceCents: row.monthly_price_cents, currency: row.currency };
}

/** A function bundle: the Polar product id and/or the Stripe price id are the provider references; the active provider decides which one counts. */
export async function upsertBundle(input: { id: string; name: string; description: string; stripePriceId: string | null; polarProductId?: string | null; monthlyPriceCents: number; currency?: string }, client?: Queryable) {
  if (input.stripePriceId !== null && !/^price_[A-Za-z0-9]+$/.test(input.stripePriceId)) throw new StoreError("stripe_price_id_invalid", 400);
  const polarProductId = input.polarProductId ?? null;
  if (polarProductId !== null && !POLAR_PRODUCT_ID.test(polarProductId)) throw new StoreError("polar_product_id_invalid", 400);
  if (!Number.isSafeInteger(input.monthlyPriceCents) || input.monthlyPriceCents < 0) throw new StoreError("monthly_price_invalid", 400);
  await db(client).query(
    "INSERT INTO company_os_function_bundles(id,name,description,stripe_price_id,polar_product_id,monthly_price_cents,currency) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,stripe_price_id=EXCLUDED.stripe_price_id,polar_product_id=EXCLUDED.polar_product_id,monthly_price_cents=EXCLUDED.monthly_price_cents,currency=EXCLUDED.currency,updated_at=now()",
    [input.id, input.name, input.description, input.stripePriceId, polarProductId, input.monthlyPriceCents, (input.currency ?? "chf").toLowerCase()],
  );
}

export async function addPackageToBundle(bundleId: string, packageId: string, client?: Queryable) {
  const q = db(client);
  const bundle = await q.query("SELECT id FROM company_os_function_bundles WHERE id=$1", [bundleId]);
  if (!bundle.rowCount) throw new StoreError("bundle_not_found", 404);
  const pkg = await q.query("SELECT id FROM company_os_packages WHERE id=$1", [packageId]);
  if (!pkg.rowCount) throw new StoreError("package_not_found", 404);
  const candidateVersions = await q.query("SELECT version,manifest FROM company_os_package_versions WHERE package_id=$1 AND status='published'", [packageId]);
  const candidate = candidateVersions.rows.reduce<Record<string, unknown> | null>((latest, row) => !latest || compareSemver(row.version as string, latest.version as string) > 0 ? row : latest, null);
  if ((candidate?.manifest as Record<string, unknown> | undefined)?.functionLead === true) {
    const otherVersions = await q.query("SELECT bp.package_id,v.version,v.manifest FROM company_os_bundle_packages bp JOIN company_os_package_versions v ON v.package_id=bp.package_id AND v.status='published' WHERE bp.bundle_id=$1 AND bp.package_id<>$2", [bundleId, packageId]);
    const latestByPackage = new Map<string, Record<string, unknown>>();
    for (const row of otherVersions.rows) {
      const current = latestByPackage.get(row.package_id as string);
      if (!current || compareSemver(row.version as string, current.version as string) > 0) latestByPackage.set(row.package_id as string, row);
    }
    const leadPackageIds: string[] = [];
    latestByPackage.forEach((row, modelId) => {
      if ((row.manifest as Record<string, unknown> | undefined)?.functionLead === true) leadPackageIds.push(modelId);
    });
    const existing = leadPackageIds.sort()[0];
    if (existing) throw new StoreError(`function_bundle_lead_conflict:${existing}`);
  }
  await q.query("INSERT INTO company_os_bundle_packages(bundle_id,package_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [bundleId, packageId]);
}

export function compareSemver(a: string, b: string): number {
  const parse = (value: string) => {
    const clean = value.split("+", 1)[0];
    const dash = clean.indexOf("-");
    return { core: (dash < 0 ? clean : clean.slice(0, dash)).split(".").map((part) => Number.parseInt(part, 10) || 0), prerelease: dash < 0 ? [] : clean.slice(dash + 1).split(".") };
  };
  const [left, right] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i += 1) if ((left.core[i] ?? 0) !== (right.core[i] ?? 0)) return (left.core[i] ?? 0) - (right.core[i] ?? 0);
  if (!left.prerelease.length || !right.prerelease.length) return left.prerelease.length === right.prerelease.length ? 0 : left.prerelease.length ? -1 : 1;
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i += 1) {
    const [x, y] = [left.prerelease[i], right.prerelease[i]];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const [xn, yn] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xn && yn) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export type CatalogPackage = {
  modelId: string;
  name: string;
  summary: string;
  versionId: string;
  version: string;
  packageDigest: string;
  publisherKeyId: string | null;
  publisherId: string | null;
  publisherName: string | null;
  permissions: string[];
  permissionDescriptions: string[];
  /** Empty when the signed manifest has no installation questions. F24: `multiple` (repository slots only) passes through unchanged. */
  slots: PublicSlot[];
  description: string;
  minCompanyOsVersion: string;
  maxCompanyOsVersion: string | null;
  installation: { installationId: string; state: string; localAgentDefinitionId: string | null } | null;
  /** Present only for a package the appliance has installed through an active bundle subscription. */
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  artifact?: { downloadPath: string; packageDigest: string; publisherKeyId: string | null; publisherSignature: string; manifest: Record<string, unknown> };
  permissionChanges?: { added: string[]; removed: string[] };
  releaseNotes?: string | null;
  /** Present only when this signed package version is the bundle's function lead. */
  functionLead?: true;
};

export type CatalogBundle = {
  bundleId: string;
  name: string;
  description: string;
  monthlyPriceCents: number;
  currency: string;
  priceConfigured: boolean;
  /**
   * ST1: whether the box can buy this function itself (a checkout at the billing provider).
   * `false` when the provider has no price for it or Old School sells it only by order: the box
   * then says "Ask Old School" instead of Subscribe. `purchase` names which of the two it is.
   */
  buyable: boolean;
  purchase: "checkout" | "order";
  image: BundleImage | null;
  /** `billing` (ST1): "invoice" for a subscription Old School granted by order, "provider" for a paid checkout; `endsAt`: an order's end date. */
  subscription: { subscriptionId: string; state: string; checkoutState: string | null; checkoutSessionId: string | null; cancelEffectiveAt: string | null; message: string | null; billing: "invoice" | "provider"; endsAt: string | null } | null;
  /** Paid copies of this function on this box. Pending and ended checkouts are not entitlements. */
  entitlements: Array<{ subscriptionId: string; copyNumber: number; description: string; state: string; installationIds: string[]; cancelEffectiveAt: string | null }>;
  packages: CatalogPackage[];
};

export type CatalogOptions = {
  /** Whether the active billing provider has a reference for the bundle (T6b.1); Stripe's price by default. */
  priceConfigured?: (bundle: ReturnType<typeof billingBundle>) => boolean;
  /** T55 sends this signed query value: base64url(JSON([{installationId,versionId}])). */
  installedVersions?: Map<string, string>;
};

/** The signed appliance contract uses a bare SHA-256 hex digest and a same-origin path. */
function applianceImageMetadata(row: { contentSha256: string; width: number; height: number }): BundleImage {
  const match = /^sha256:([0-9a-f]{64})$/.exec(row.contentSha256);
  if (!match) throw new StoreError("bundle_image_digest_invalid", 500);
  const sha256 = match[1];
  return { url: `/api/company-os/v1/catalog-images/${sha256}.webp`, sha256, width: row.width, height: row.height, mediaType: "image/webp" };
}

function manifestPermissions(manifest: unknown): string[] {
  const permissions = (manifest as Record<string, unknown> | null)?.permissions;
  return Array.isArray(permissions) ? permissions.filter((permission): permission is string => typeof permission === "string") : [];
}

function permissionChanges(installedManifest: unknown, latestManifest: unknown) {
  const installed = manifestPermissions(installedManifest);
  const latest = manifestPermissions(latestManifest);
  const installedSet = new Set(installed);
  const latestSet = new Set(latest);
  return { added: latest.filter((permission) => !installedSet.has(permission)), removed: installed.filter((permission) => !latestSet.has(permission)) };
}

/** What one enrolled appliance may see: every active bundle with its packages, and the appliance's own state on each. */
export async function catalogForAppliance(tenantId: string, instanceId: string, options: CatalogOptions = {}, client?: Queryable): Promise<CatalogBundle[]> {
  const q = db(client);
  const priced = options.priceConfigured ?? ((bundle) => Boolean(bundle.stripePriceId));
  const bundles = await q.query("SELECT b.id,b.name,b.description,b.stripe_price_id,b.polar_product_id,b.monthly_price_cents,b.currency,b.sold_by_order,blob.content_sha256,blob.width,blob.height,blob.media_type FROM company_os_function_bundles b LEFT JOIN company_os_bundle_images i ON i.bundle_id=b.id LEFT JOIN company_os_bundle_image_blobs blob ON blob.content_sha256=i.content_sha256 WHERE b.status='active' ORDER BY b.name");
  const members = await q.query("SELECT bundle_id,package_id FROM company_os_bundle_packages ORDER BY bundle_id,package_id");
  const packages = await q.query("SELECT id,name,summary FROM company_os_packages WHERE status='active'");
  const versions = await q.query(
    "SELECT v.id,v.package_id,v.version,v.manifest,v.publisher_key_id,v.publisher_signature,v.artifact_sha256,v.min_company_os_version,v.release_notes,pub.publisher_id,pub.name AS publisher_name FROM company_os_package_versions v LEFT JOIN company_os_publishers pub ON pub.key_id=v.publisher_key_id WHERE v.status='published'",
  );
  const subscriptions = await q.query(
    "SELECT id,bundle_id,copy_number,billing_description,subscription_state,checkout_session_id,cancel_effective_at,checkout_abandoned_at,entitled_at,billing_provider,billing_ends_at,created_at FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 ORDER BY copy_number,CASE WHEN subscription_state IN ('active','cancel_at_period_end') THEN 0 WHEN subscription_state IN ('checkout_pending','past_due','suspended','cancellation_pending_uninstall') THEN 1 ELSE 2 END,created_at DESC",
    [tenantId, instanceId],
  );
  const installations = await q.query(
    "SELECT id,package_id,bundle_subscription_id,installed_version_id,installation_state,local_agent_definition_id,created_at FROM company_os_installations WHERE tenant_id=$1 AND instance_id=$2 AND installation_state NOT IN ('removed','failed') ORDER BY created_at DESC",
    [tenantId, instanceId],
  );
  const packageById = new Map(packages.rows.map((row) => [row.id as string, row]));
  const versionById = new Map(versions.rows.map((row) => [row.id as string, row]));
  const latestVersion = new Map<string, Record<string, unknown>>();
  for (const row of versions.rows) {
    const current = latestVersion.get(row.package_id as string);
    if (!current || compareSemver(row.version as string, current.version as string) > 0) latestVersion.set(row.package_id as string, row);
  }
  const installationIdsBySubscription = new Map<string, string[]>();
  for (const row of installations.rows) {
    const subscriptionId = row.bundle_subscription_id as string | null;
    if (subscriptionId) installationIdsBySubscription.set(subscriptionId, [...(installationIdsBySubscription.get(subscriptionId) ?? []), row.id as string]);
  }
  const subscriptionByBundle = new Map<string, Record<string, unknown>>();
  for (const row of subscriptions.rows) {
    if (Number(row.copy_number) !== 1) continue;
    const existing = subscriptionByBundle.get(row.bundle_id as string);
    // the live subscription wins over an ended one; otherwise the newest
    const live = (state: unknown) => !["cancelled"].includes(String(state));
    if (!existing || (!live(existing.subscription_state) && live(row.subscription_state))) subscriptionByBundle.set(row.bundle_id as string, row);
  }
  return bundles.rows.map((bundle) => {
    const subscription = subscriptionByBundle.get(bundle.id as string);
    const soldByOrder = bundle.sold_by_order === true;
    const buyable = !soldByOrder && priced(billingBundle(bundle as BundleRow));
    const bundleSubscriptions = subscriptions.rows.filter((row) => row.bundle_id === bundle.id);
    const entitledSubscriptions = bundleSubscriptions.filter((row) => row.entitled_at && row.subscription_state !== "cancelled");
    const packageIds = members.rows.filter((m) => m.bundle_id === bundle.id).map((m) => m.package_id as string);
    const items: CatalogPackage[] = [];
    for (const packageId of packageIds) {
      const pkg = packageById.get(packageId);
      const version = latestVersion.get(packageId);
      if (!pkg || !version) continue;
      const manifest = (version.manifest ?? {}) as Record<string, unknown>;
      const compatibility = (manifest.companyOsCompatibility ?? {}) as Record<string, unknown>;
      const copyOneSubscription = bundleSubscriptions.find((row) => Number(row.copy_number) === 1 && row.subscription_state !== "cancelled");
      const installation = copyOneSubscription ? installations.rows.find((row) => row.package_id === packageId && row.bundle_subscription_id === copyOneSubscription.id) : undefined;
      const item: CatalogPackage = {
        modelId: packageId,
        name: pkg.name as string,
        summary: pkg.summary as string,
        versionId: version.id as string,
        version: version.version as string,
        packageDigest: version.artifact_sha256 as string,
        publisherKeyId: (version.publisher_key_id as string | null) ?? null,
        publisherId: (version.publisher_id as string | null) ?? null,
        publisherName: (version.publisher_name as string | null) ?? null,
        permissions: manifestPermissions(manifest),
        permissionDescriptions: manifestPermissions(manifest).map((permission) => describePermission(permission)),
        slots: Array.isArray(manifest.slots) ? manifest.slots.filter(isPublicSlot) : [],
        description: typeof manifest.summary === "string" ? manifest.summary : (pkg.summary as string),
        minCompanyOsVersion: version.min_company_os_version as string,
        maxCompanyOsVersion: typeof compatibility.maxVersion === "string" ? compatibility.maxVersion : null,
        installation: installation ? { installationId: installation.id as string, state: installation.installation_state as string, localAgentDefinitionId: (installation.local_agent_definition_id as string | null) ?? null } : null,
      };
      if (manifest.functionLead === true) item.functionLead = true;
      const reportedVersionId = installation && options.installedVersions ? options.installedVersions.get(installation.id as string) : undefined;
      const installedCandidate = installation ? versionById.get(reportedVersionId ?? (options.installedVersions ? "" : installation.installed_version_id as string)) : undefined;
      const installed = installedCandidate?.package_id === packageId ? installedCandidate : undefined;
      if (subscription?.subscription_state === "active" && installation && installed) {
        const installedManifest = (installed.manifest ?? {}) as Record<string, unknown>;
        const updateAvailable = compareSemver(version.version as string, installed.version as string) > 0;
        item.installedVersion = installed.version as string;
        item.latestVersion = version.version as string;
        item.updateAvailable = updateAvailable;
        item.permissionChanges = permissionChanges(installedManifest, manifest);
        item.releaseNotes = typeof version.release_notes === "string" ? version.release_notes : null;
        if (updateAvailable) item.artifact = {
          downloadPath: `/api/company-os/v1/installations/${installation.id as string}/package?versionId=${version.id as string}`,
          packageDigest: version.artifact_sha256 as string,
          publisherKeyId: (version.publisher_key_id as string | null) ?? null,
          publisherSignature: version.publisher_signature as string,
          manifest,
        };
      }
      items.push(item);
    }
    return {
      bundleId: bundle.id as string,
      name: bundle.name as string,
      description: bundle.description as string,
      monthlyPriceCents: bundle.monthly_price_cents as number,
      currency: bundle.currency as string,
      // a function sold only by order shows no price to buy on older boxes either ("Subscribe (no price yet)", disabled)
      priceConfigured: buyable,
      buyable,
      purchase: buyable ? "checkout" : "order",
      image: bundle.content_sha256 ? applianceImageMetadata({ contentSha256: bundle.content_sha256 as string, width: Number(bundle.width), height: Number(bundle.height) }) : null,
      subscription: subscription
        ? {
            subscriptionId: subscription.id as string,
            // Preserve existing client state values. New clients can use checkoutState/message.
            state: subscription.subscription_state as string,
            checkoutState: subscription.checkout_abandoned_at ? "abandoned" : null,
            checkoutSessionId: (subscription.checkout_session_id as string | null) ?? null,
            cancelEffectiveAt: subscription.cancel_effective_at ? new Date(subscription.cancel_effective_at as string).toISOString() : null,
            message: subscription.checkout_abandoned_at ? "Checkout not finished. Subscribe again" : null,
            billing: subscription.billing_provider === "invoice" ? "invoice" : "provider",
            endsAt: iso(subscription.billing_ends_at),
          }
        : null,
      entitlements: entitledSubscriptions.map((row) => ({
        subscriptionId: row.id as string,
        copyNumber: Number(row.copy_number),
        description: row.billing_description as string,
        state: row.subscription_state as string,
        installationIds: [...(installationIdsBySubscription.get(row.id as string) ?? [])].sort(),
        cancelEffectiveAt: row.cancel_effective_at ? new Date(row.cancel_effective_at as string).toISOString() : null,
      })),
      packages: items,
    };
  });
}

// --- bundle subscriptions -----------------------------------------------------------------
// One row per paid function copy on one enrolled box. Provider objects stay opaque:
// billing_provider, provider_checkout_id, provider_subscription_id, provider_customer_id.

export type BundleSubscriptionRow = {
  id: string;
  tenant_id: string;
  instance_id: string;
  bundle_id: string;
  copy_number: number;
  requested_installation_id: string | null;
  billing_description: string;
  checkout_session_id: string | null;
  billing_provider: string | null;
  provider_checkout_id: string | null;
  provider_subscription_id: string | null;
  provider_customer_id: string | null;
  subscription_state: string;
  entitled_at: unknown;
  cancel_effective_at: unknown;
  stopped_at: unknown;
  checkout_abandoned_at: unknown;
  /** ST1: an order's dates and the administrator's end (null on a paid checkout) */
  billing_starts_at?: unknown;
  billing_ends_at?: unknown;
  admin_ended_at?: unknown;
  /** ST1 plans: the box's plan this subscription rides on (null without one) */
  box_plan_id?: string | null;
  created_at: unknown;
};

/** ST1 plans: the box's plan and the month's lines, the same ones Old School invoices from. */
export async function boxPlanForAppliance(tenantId: string, instanceId: string, month?: string, client?: Queryable, now = new Date(), options: { ledger?: boolean } = {}) {
  // AI1 ledger: a box that can show its top-up balance says so (store/plan?ai=ledger); from then on its
  // key carries top-ups over and it is offered top-ups
  if (options.ledger) await enableLedger(db(client), { tenantId, instanceId, now });
  const view = await boxPlanView(db(client), { tenantId, instanceId, month, now });
  // AI1: whether the store holds this box's key limit (the box then locks its own limit to the
  // allowance), and what its administrator may top up this month (the current month only)
  const current = view.month === currentMonth(now);
  const managed = await aiManaged(db(client), { tenantId, instanceId, now });
  const topUp = current && managed ? await topUpOffer(db(client), { tenantId, instanceId, now }) : null;
  const ledger = await ledgerView(db(client), { tenantId, instanceId });
  return { ...view, aiAllowance: { ...view.aiAllowance, managed, topUp, ...ledger } };
}

/**
 * AI1: a top-up a box's administrator bought inside the box: the invoice line, the record and the
 * key's new limit at OpenRouter, in one transaction (a refused limit leaves nothing recorded).
 */
export async function topUpForAppliance(input: { tenantId: string; instanceId: string; amountChfCents: number; requestedBy: string; now?: Date }, request?: { idempotencyKey: string; operation: string }) {
  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN");
    // Codex P1: the request's answer is stored with the purchase, in the same transaction, so a retry
    // of a committed top-up is answered from it and never buys again (idempotent() finds it completed).
    // Codex P2 (round 9): that answer and the COMMIT run inside topUpByBox's guard, so a purchase that
    // rolls back after OpenRouter took the new limit puts the key's previous limit back
    return await topUpByBox(client, { ...input, openrouter: openRouterKeys(), finish: async (result: unknown) => {
      if (request) await client.query(
        "UPDATE company_os_idempotency SET status='completed',response_body=$4,completed_at=now() WHERE tenant_id=$1 AND idempotency_key=$2 AND operation=$3 AND status='processing'",
        [input.tenantId, request.idempotencyKey, request.operation, JSON.stringify(result)],
      );
      try {
        await client.query("COMMIT");
      } catch (error) {
        // round 9 review: the server may have committed and only its answer was lost; the stored answer,
        // read on another connection, tells. A committed purchase keeps its limit (no stop for a paid top-up)
        if (request) {
          const seen = await getPgPool().query("SELECT status FROM company_os_idempotency WHERE tenant_id=$1 AND idempotency_key=$2 AND operation=$3", [input.tenantId, request.idempotencyKey, request.operation]).catch(() => null);
          if (seen?.rows[0]?.status === "completed") return;
        }
        throw error;
      }
    } });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * ST1: the dates the store keeps itself (an order's end date, the end of an administrator's
 * grace), applied in one transaction before the store answers a box, and by the reconcile cron.
 */
export async function applyDueOrderDates(scope: { tenantId?: string; instanceId?: string; now?: Date } = {}) {
  const client = await getPgPool().connect();
  try {
    await client.query("BEGIN");
    const result = await applyDueSubscriptionDates(client, scope);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function bundleForCheckout(bundleId: string, client?: Queryable) {
  const r = await db(client).query("SELECT id,name,description,stripe_price_id,polar_product_id,monthly_price_cents,currency,sold_by_order FROM company_os_function_bundles WHERE id=$1 AND status='active'", [bundleId]);
  if (!r.rowCount) throw new StoreError("bundle_not_found", 404);
  // ST1: Old School sells this function only by order; the box says "Ask Old School"
  if (r.rows[0].sold_by_order === true) throw new StoreError("bundle_sold_by_order_ask_old_school", 409);
  return r.rows[0] as BundleRow;
}

/** The email the owner gave when the enrolment code was issued, if any: pre-fills the provider's checkout. */
export async function ownerEmail(tenantId: string, client?: Queryable): Promise<string | null> {
  const r = await db(client).query("SELECT owner_email FROM company_os_enrolment_codes WHERE tenant_id=$1 AND owner_email IS NOT NULL ORDER BY created_at DESC LIMIT 1", [tenantId]);
  return (r.rows[0]?.owner_email as string | undefined) ?? null;
}

export async function liveSubscriptionForCopy(tenantId: string, instanceId: string, bundleId: string, copyNumber: number, client?: Queryable) {
  const r = await db(client).query(
    "SELECT id,copy_number,requested_installation_id,billing_description,subscription_state,checkout_session_id,billing_provider,provider_checkout_id,provider_subscription_id,provider_customer_id FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 AND bundle_id=$3 AND copy_number=$4 AND subscription_state IN ('checkout_pending','active','past_due','suspended','cancellation_pending_uninstall','cancel_at_period_end') ORDER BY CASE WHEN subscription_state IN ('active','cancel_at_period_end') THEN 0 ELSE 1 END,created_at DESC LIMIT 1",
    [tenantId, instanceId, bundleId, copyNumber],
  );
  return (r.rows[0] as Pick<BundleSubscriptionRow, "id" | "copy_number" | "requested_installation_id" | "billing_description" | "subscription_state" | "checkout_session_id" | "billing_provider" | "provider_checkout_id" | "provider_subscription_id" | "provider_customer_id"> | undefined) ?? null;
}

export async function liveSubscription(tenantId: string, instanceId: string, bundleId: string, client?: Queryable) {
  return liveSubscriptionForCopy(tenantId, instanceId, bundleId, 1, client);
}

/** Resolve F12's checkout selector. A fresh installation id receives the next stable copy number. */
export async function checkoutCopySelection(tenantId: string, instanceId: string, bundleId: string, selector: { copyNumber?: number; installationId?: string }, client?: Queryable) {
  const q = db(client);
  if (selector.copyNumber) return { copyNumber: selector.copyNumber, requestedInstallationId: null as string | null };
  if (!selector.installationId) return { copyNumber: 1, requestedInstallationId: null as string | null };
  const bound = await q.query(
    "SELECT s.copy_number FROM company_os_bundle_subscriptions s LEFT JOIN company_os_installations i ON i.bundle_subscription_id=s.id WHERE s.tenant_id=$1 AND s.instance_id=$2 AND s.bundle_id=$3 AND (s.requested_installation_id=$4 OR i.id=$4) ORDER BY s.created_at DESC LIMIT 1",
    [tenantId, instanceId, bundleId, selector.installationId],
  );
  if (bound.rowCount) return { copyNumber: Number(bound.rows[0].copy_number), requestedInstallationId: selector.installationId };
  const next = await q.query("SELECT COALESCE(MAX(copy_number),0)::int+1 AS copy_number FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 AND bundle_id=$3", [tenantId, instanceId, bundleId]);
  return { copyNumber: Number(next.rows[0]?.copy_number ?? 1), requestedInstallationId: selector.installationId };
}

export async function createBundleSubscription(input: { tenantId: string; instanceId: string; bundleId: string; provider: string; copyNumber: number; requestedInstallationId: string | null; billingDescription: string }, client?: Queryable) {
  const id = randomUUID();
  const checkoutSessionId = randomUUID();
  await db(client).query(
    "INSERT INTO company_os_bundle_subscriptions(id,tenant_id,instance_id,bundle_id,copy_number,requested_installation_id,billing_description,checkout_session_id,billing_provider,subscription_state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'checkout_pending')",
    [id, input.tenantId, input.instanceId, input.bundleId, input.copyNumber, input.requestedInstallationId, input.billingDescription, checkoutSessionId, input.provider],
  );
  return { subscriptionId: id, checkoutSessionId };
}

export async function recordBundleCheckout(subscriptionId: string, providerCheckoutId: string, client?: Queryable) {
  await db(client).query("UPDATE company_os_bundle_subscriptions SET provider_checkout_id=$2,updated_at=now() WHERE id=$1", [subscriptionId, providerCheckoutId]);
}

type StaleCheckoutScope = { tenantId: string; instanceId: string; bundleId: string; copyNumber: number } | { limit: number };

/** Release a failed attempt immediately, or recover unrecorded checkouts after the in-flight window. */
export async function abandonBundleCheckout(target: string | StaleCheckoutScope, client?: Queryable) {
  const unrecorded = "subscription_state='checkout_pending' AND provider_subscription_id IS NULL AND (provider_checkout_id IS NULL OR provider_checkout_id='')";
  const stale = `${unrecorded} AND created_at < now()-interval '15 minutes'`;
  const update = "UPDATE company_os_bundle_subscriptions SET subscription_state='cancelled',stopped_at=now(),updated_at=now()";
  const q = db(client);
  if (typeof target === "string") {
    const changed = await q.query(`${update} WHERE id=$1 AND ${unrecorded}`, [target]);
    return changed.rowCount ?? 0;
  }
  let changed;
  if ("limit" in target) {
    const limit = Math.max(1, Math.min(target.limit, 100));
    const batch = await q.query(`SELECT id FROM company_os_bundle_subscriptions WHERE ${stale} ORDER BY created_at,id LIMIT $1`, [limit]);
    if (!batch.rows.length) return 0;
    // A provider ID or another cleanup can win between selection and update.
    const ids = batch.rows.map(row => row.id);
    const placeholders = ids.map((_, index) => `$${index + 1}`).join(",");
    changed = await q.query(`${update} WHERE id IN (${placeholders}) AND ${stale} RETURNING id`, ids);
  } else {
    changed = await q.query(
      `${update} WHERE tenant_id=$1 AND instance_id=$2 AND bundle_id=$3 AND copy_number=$4 AND ${stale} RETURNING id`,
      [target.tenantId, target.instanceId, target.bundleId, target.copyNumber],
    );
  }
  changed.rows.forEach(() => console.info("[faivr-store] checkout_abandoned missing_provider_checkout_id"));
  return changed.rows.length;
}

export type PendingBundleCheckout = {
  id: string;
  tenantId: string;
  instanceId: string;
  provider: string;
  providerCheckoutId: string;
};

/** Pending checkouts older than 15 minutes. Customer data is intentionally not selected. */
export async function pendingBundleCheckouts(filter: { tenantId?: string; instanceId?: string; limit?: number } = {}, client?: Queryable): Promise<PendingBundleCheckout[]> {
  const limit = Math.max(1, Math.min(filter.limit ?? 50, 100));
  const r = await db(client).query("SELECT id,tenant_id,instance_id,billing_provider,provider_checkout_id FROM company_os_bundle_subscriptions WHERE subscription_state='checkout_pending' AND provider_checkout_id IS NOT NULL AND provider_checkout_id<>'' AND created_at <= now()-interval '15 minutes' AND ($1::uuid IS NULL OR tenant_id=$1::uuid) AND ($2::uuid IS NULL OR instance_id=$2::uuid) ORDER BY updated_at ASC,id ASC LIMIT $3", [filter.tenantId ?? null, filter.instanceId ?? null, limit]);
  return r.rows.map((row) => ({ id: row.id as string, tenantId: row.tenant_id as string, instanceId: row.instance_id as string, provider: row.billing_provider as string, providerCheckoutId: row.provider_checkout_id as string }));
}

/** Moves an attempted provider lookup behind other pending rows on a later bounded cron run. */
export async function markBundleCheckoutChecked(checkout: PendingBundleCheckout, client?: Queryable) {
  await db(client).query("UPDATE company_os_bundle_subscriptions SET updated_at=now() WHERE id=$1 AND tenant_id=$2 AND instance_id=$3 AND billing_provider=$4 AND provider_checkout_id=$5 AND subscription_state='checkout_pending'", [checkout.id, checkout.tenantId, checkout.instanceId, checkout.provider, checkout.providerCheckoutId]);
}

/** Applies provider truth only to the exact box-bound pending checkout. */
export async function reconcileBundleCheckout(input: PendingBundleCheckout & { state: "active" | "abandoned"; providerSubscriptionId?: string | null; providerCustomerId?: string | null; cancelAtPeriodEnd?: boolean; cancelEffectiveAt?: string | null }, client?: Queryable) {
  const q = db(client);
  if (input.state === "active") {
    if (!input.providerSubscriptionId) return false;
    const r = await q.query("UPDATE company_os_bundle_subscriptions SET subscription_state=CASE WHEN $8::boolean THEN 'cancel_at_period_end' ELSE 'active' END,provider_subscription_id=$6,provider_customer_id=COALESCE($7,provider_customer_id),cancel_effective_at=CASE WHEN $8::boolean THEN $9::timestamptz ELSE NULL END,entitled_at=COALESCE(entitled_at,now()),checkout_abandoned_at=NULL,stopped_at=NULL,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND instance_id=$3 AND billing_provider=$4 AND provider_checkout_id=$5 AND subscription_state='checkout_pending' RETURNING id", [input.id, input.tenantId, input.instanceId, input.provider, input.providerCheckoutId, input.providerSubscriptionId, input.providerCustomerId ?? null, input.cancelAtPeriodEnd === true, input.cancelEffectiveAt ?? null]);
    return Boolean(r.rowCount);
  }
  const r = await q.query("UPDATE company_os_bundle_subscriptions SET subscription_state='cancelled',checkout_abandoned_at=now(),stopped_at=now(),updated_at=now() WHERE id=$1 AND tenant_id=$2 AND instance_id=$3 AND billing_provider=$4 AND provider_checkout_id=$5 AND subscription_state='checkout_pending' RETURNING id", [input.id, input.tenantId, input.instanceId, input.provider, input.providerCheckoutId]);
  return Boolean(r.rowCount);
}

/**
 * The provider reports the checkout paid and its subscription created: the appliance may now
 * install the bundle's packages. The row is found by the provider's checkout id (the one the
 * store recorded when it created the checkout); the metadata the provider echoes back must
 * agree with it when present.
 */
export async function activateBundleSubscription(input: { provider: string; providerCheckoutId: string; providerSubscriptionId: string; providerCustomerId?: string | null; subscriptionId?: string | null; tenantId?: string | null; instanceId?: string | null; copyNumber?: number | null }, client?: Queryable) {
  const r = await db(client).query(
    "UPDATE company_os_bundle_subscriptions SET subscription_state='active',provider_subscription_id=$3,provider_customer_id=COALESCE($4,provider_customer_id),checkout_abandoned_at=NULL,stopped_at=CASE WHEN checkout_abandoned_at IS NOT NULL THEN NULL ELSE stopped_at END,entitled_at=COALESCE(entitled_at,now()),updated_at=now() WHERE billing_provider=$1 AND provider_checkout_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND ($5::uuid IS NULL OR id=$5::uuid) AND ($6::uuid IS NULL OR tenant_id=$6::uuid) AND ($7::uuid IS NULL OR instance_id=$7::uuid) AND ($8::int IS NULL OR copy_number=$8::int) AND (subscription_state IN ('checkout_pending','active','past_due') OR checkout_abandoned_at IS NOT NULL) RETURNING id",
    [input.provider, input.providerCheckoutId, input.providerSubscriptionId, input.providerCustomerId ?? null, input.subscriptionId ?? null, input.tenantId ?? null, input.instanceId ?? null, input.copyNumber ?? null],
  );
  return Boolean(r.rowCount);
}

export async function bundleSubscriptionRow(tenantId: string, instanceId: string, filter: { subscriptionId?: string; bundleId?: string; copyNumber?: number; installationId?: string }, client?: Queryable): Promise<BundleSubscriptionRow | null> {
  const q = db(client);
  const r = filter.subscriptionId
    ? await q.query("SELECT * FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 AND id=$3", [tenantId, instanceId, filter.subscriptionId])
    : filter.installationId
      ? await q.query("SELECT DISTINCT s.* FROM company_os_bundle_subscriptions s LEFT JOIN company_os_installations i ON i.bundle_subscription_id=s.id WHERE s.tenant_id=$1 AND s.instance_id=$2 AND (s.requested_installation_id=$3 OR i.id=$3) ORDER BY s.created_at DESC LIMIT 1", [tenantId, instanceId, filter.installationId])
      : await q.query("SELECT * FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 AND bundle_id=$3 AND copy_number=$4 ORDER BY CASE WHEN subscription_state IN ('active','cancel_at_period_end') THEN 0 WHEN subscription_state IN ('checkout_pending','past_due','suspended','cancellation_pending_uninstall') THEN 1 ELSE 2 END,created_at DESC LIMIT 1", [tenantId, instanceId, filter.bundleId, filter.copyNumber ?? 1]);
  return (r.rows[0] as BundleSubscriptionRow | undefined) ?? null;
}

const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);

/** What the appliance polls: the provider-neutral state, never a provider id. */
export function subscriptionViewOf(row: BundleSubscriptionRow) {
  return {
    subscriptionId: row.id,
    bundleId: row.bundle_id,
    copyNumber: Number(row.copy_number),
    description: row.billing_description,
    requestedInstallationId: row.requested_installation_id ?? null,
    subscriptionState: row.subscription_state,
    checkoutState: row.checkout_abandoned_at ? "abandoned" : null,
    message: row.checkout_abandoned_at ? "Checkout not finished. Subscribe again" : null,
    checkoutSessionId: row.checkout_session_id ?? null,
    entitledAt: iso(row.entitled_at),
    cancelEffectiveAt: iso(row.cancel_effective_at),
    stoppedAt: iso(row.stopped_at),
    // ST1: billed by invoice (granted by order) or through the provider's checkout; an order's end date
    billing: row.billing_provider === "invoice" ? "invoice" : "provider",
    endsAt: iso(row.billing_ends_at),
  };
}

export async function subscriptionView(tenantId: string, instanceId: string, filter: { subscriptionId?: string; bundleId?: string; copyNumber?: number; installationId?: string }, client?: Queryable) {
  const row = await bundleSubscriptionRow(tenantId, instanceId, filter, client);
  return row ? subscriptionViewOf(row) : null;
}

export type BundleSubscriptionTransition = "past_due" | "active" | "uncancelled" | "cancel_at_period_end" | "cancelled";

/**
 * A provider event on the bundle subscription it sold; the installation mirror is derived from it.
 *
 * - `active`: back from past due (a scheduled cancellation is not undone by a payment)
 * - `uncancelled`: the scheduled cancellation reverted before the period end
 * - `cancel_at_period_end`: active until the period end, the date recorded
 * - `cancelled`: billing stopped
 */
export async function markBundleSubscriptionState(provider: string, providerSubscriptionId: string, transition: BundleSubscriptionTransition, effectiveAt: string | null, client?: Queryable) {
  const q = db(client);
  const statements: Record<BundleSubscriptionTransition, string> = {
    cancelled: "UPDATE company_os_bundle_subscriptions SET subscription_state='cancelled',stopped_at=$3,updated_at=now() WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND subscription_state<>'cancelled' RETURNING id",
    cancel_at_period_end: "UPDATE company_os_bundle_subscriptions SET subscription_state='cancel_at_period_end',cancel_effective_at=$3,updated_at=now() WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND subscription_state IN ('active','past_due','cancellation_pending_uninstall','cancel_at_period_end') RETURNING id",
    past_due: "UPDATE company_os_bundle_subscriptions SET subscription_state='past_due',updated_at=now() WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND subscription_state='active' AND $3::text IS NULL RETURNING id",
    active: "UPDATE company_os_bundle_subscriptions SET subscription_state='active',updated_at=now() WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND subscription_state IN ('past_due','suspended') AND $3::text IS NULL RETURNING id",
    uncancelled: "UPDATE company_os_bundle_subscriptions SET subscription_state='active',cancel_effective_at=NULL,updated_at=now() WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND subscription_state='cancel_at_period_end' AND $3::text IS NULL RETURNING id",
  };
  const effective = transition === "cancelled" || transition === "cancel_at_period_end" ? (effectiveAt ?? new Date().toISOString()) : null;
  const r = await q.query(statements[transition], [provider, providerSubscriptionId, effective]);
  if (!r.rowCount) return false;
  const ids = r.rows.map((row) => row.id as string);
  const state = transition === "uncancelled" ? "active" : transition;
  // mirror on the installations that ride this subscription (the appliance polls both)
  await q.query("UPDATE company_os_installations SET subscription_state=$2,updated_at=now() WHERE bundle_subscription_id = ANY($1::uuid[])", [ids, state]);
  if (transition === "cancel_at_period_end") await q.query("UPDATE company_os_installations SET billing_cancel_effective_at=$2,updated_at=now() WHERE bundle_subscription_id = ANY($1::uuid[])", [ids, effective]);
  if (transition === "uncancelled") await q.query("UPDATE company_os_installations SET billing_cancel_effective_at=NULL,updated_at=now() WHERE bundle_subscription_id = ANY($1::uuid[])", [ids]);
  if (transition === "cancelled") await q.query("UPDATE company_os_installations SET billing_stopped_at=COALESCE(billing_stopped_at,$2),updated_at=now() WHERE bundle_subscription_id = ANY($1::uuid[]) AND installation_state='removed'", [ids, effective]);
  return true;
}

export async function rememberProviderCustomer(provider: string, providerSubscriptionId: string, providerCustomerId: string, client?: Queryable) {
  await db(client).query("UPDATE company_os_bundle_subscriptions SET provider_customer_id=$3,updated_at=now() WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL AND provider_customer_id IS NULL", [provider, providerSubscriptionId, providerCustomerId]);
}

/**
 * A catch-all provider update (Polar's subscription.updated): a refresh of the known fields,
 * never a state source of its own. It records the period end of a scheduled cancellation,
 * moves active <-> past_due when the provider says so, and never touches a pending checkout
 * or an ended subscription.
 */
export async function refreshBundleSubscription(provider: string, providerSubscriptionId: string, view: { state: string | null; periodEnd: string | null; providerCustomerId: string | null }, client?: Queryable) {
  const q = db(client);
  const r = await q.query("SELECT id,subscription_state FROM company_os_bundle_subscriptions WHERE billing_provider=$1 AND provider_subscription_id=$2 AND billing_provider<>'invoice' AND admin_ended_at IS NULL", [provider, providerSubscriptionId]);
  const row = r.rows[0] as { id: string; subscription_state: string } | undefined;
  if (!row) return false;
  if (view.providerCustomerId) await rememberProviderCustomer(provider, providerSubscriptionId, view.providerCustomerId, q);
  if (row.subscription_state === "cancel_at_period_end" && view.periodEnd) {
    // ST1: the guard sits in the UPDATE itself, so an administrator's end committed after the
    // SELECT above still wins (the row is re-checked under its lock); the mirror follows only a change
    const changed = await q.query("UPDATE company_os_bundle_subscriptions SET cancel_effective_at=$2,updated_at=now() WHERE id=$1 AND subscription_state='cancel_at_period_end' AND billing_provider<>'invoice' AND admin_ended_at IS NULL RETURNING id", [row.id, view.periodEnd]);
    if (changed.rowCount) await q.query("UPDATE company_os_installations SET billing_cancel_effective_at=$2,updated_at=now() WHERE bundle_subscription_id=$1", [row.id, view.periodEnd]);
  }
  if (view.state === "past_due" && row.subscription_state === "active") await markBundleSubscriptionState(provider, providerSubscriptionId, "past_due", null, q);
  if (view.state === "active" && row.subscription_state === "past_due") await markBundleSubscriptionState(provider, providerSubscriptionId, "active", null, q);
  return true;
}

// --- installations inside a bundle subscription ---------------------------------------------

/**
 * An installation of one package of a subscribed bundle: created straight into `entitled`,
 * because the money question was answered at the bundle checkout. The installation shares
 * the bundle subscription's identity, so the locked uninstall receipt and billing
 * acknowledgement keep working unchanged on the appliance.
 */
type StoreInstallationInput = { tenantId: string; instanceId: string; bundleId: string; modelId: string; subscriptionId?: string; copyNumber?: number; installationId?: string };

export async function createStoreInstallation(input: StoreInstallationInput, client?: Queryable) {
  // ST1 (Codex security review): one transaction, the box's row locked first (the lock order of
  // assign, grant, end-subscription and end-plan), so an administrator's end and a new install on
  // the same box run one after the other. A caller's client brings its own transaction.
  if (client) return createStoreInstallationOnLockedBox(input, client);
  const own = await getPgPool().connect();
  try {
    await own.query("BEGIN");
    const created = await createStoreInstallationOnLockedBox(input, own);
    await own.query("COMMIT");
    return created;
  } catch (error) {
    await own.query("ROLLBACK");
    throw error;
  } finally {
    own.release();
  }
}

async function createStoreInstallationOnLockedBox(input: StoreInstallationInput, q: Queryable) {
  await q.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [input.tenantId, input.instanceId]);
  const member = await q.query("SELECT 1 FROM company_os_bundle_packages WHERE bundle_id=$1 AND package_id=$2", [input.bundleId, input.modelId]);
  if (!member.rowCount) throw new StoreError("package_not_in_bundle", 404);
  const subscription = await bundleSubscriptionRow(input.tenantId, input.instanceId, input.subscriptionId
    ? { subscriptionId: input.subscriptionId }
    : input.installationId && !input.copyNumber
      ? { installationId: input.installationId }
      : { bundleId: input.bundleId, copyNumber: input.copyNumber ?? 1 }, q);
  if (subscription?.bundle_id !== input.bundleId) throw new StoreError("subscription_scope_mismatch", 409);
  if (input.copyNumber && subscription && Number(subscription.copy_number) !== input.copyNumber) throw new StoreError("copy_number_mismatch", 409);
  if (!subscription) throw new StoreError("subscription_not_active", 409);
  // the subscription's plan, read after the box lock: a plan an administrator ended, or one whose
  // end has passed, installs nothing new
  let plan: { ended_by?: unknown; ends_at?: unknown } | undefined;
  if (subscription.box_plan_id) {
    plan = (await q.query("SELECT ended_by,ends_at FROM company_os_box_plans WHERE id=$1", [subscription.box_plan_id])).rows[0];
    if (!plan || plan.ended_by || (plan.ends_at && new Date(plan.ends_at as string).getTime() <= Date.now())) throw new StoreError("box_plan_not_active", 409);
  }
  // Codex security sweep: every end date in this transaction, swept or not (an order's end date
  // that passed after the route's pre-sweep, an administrator's end, the state)
  if (subscriptionAccess({ ...subscription, plan_ended_by: plan?.ended_by ?? null, plan_ends_at: plan?.ends_at ?? null }, new Date()) !== "new") {
    throw new StoreError("subscription_not_active", 409);
  }
  // F25 (T129): the copy is the subscription; each agent of it is one installation with its own id.
  // A checkout's reserved id belongs to the one installation it was reserved for; every other agent
  // of the copy brings the box's fresh id (or gets the store's). An id another live copy reserved
  // stays that copy's.
  const reservation = subscription.requested_installation_id;
  if (input.installationId && input.installationId !== reservation) {
    const reservedElsewhere = await q.query(
      "SELECT 1 FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 AND requested_installation_id=$3 AND id<>$4 AND subscription_state<>'cancelled'",
      [input.tenantId, input.instanceId, input.installationId, subscription.id],
    );
    if (reservedElsewhere.rowCount) throw new StoreError("installation_scope_mismatch", 409);
  }
  const reservationTaken = reservation ? Boolean((await q.query("SELECT 1 FROM company_os_installations WHERE id=$1", [reservation])).rowCount) : true;
  const existing = await q.query(
    "SELECT id,installation_state FROM company_os_installations WHERE tenant_id=$1 AND instance_id=$2 AND package_id=$3 AND bundle_subscription_id=$4 AND installation_state NOT IN ('removed','failed') ORDER BY created_at DESC LIMIT 1",
    [input.tenantId, input.instanceId, input.modelId, subscription.id],
  );
  if (existing.rowCount) throw new StoreError(`package_already_installed:${existing.rows[0].id}`, 409);
  const version = await q.query(
    "SELECT id,version,artifact_sha256,publisher_key_id FROM company_os_package_versions WHERE package_id=$1 AND status='published' ORDER BY published_at DESC",
    [input.modelId],
  );
  if (!version.rowCount) throw new StoreError("package_not_found", 404);
  let latest = version.rows[0];
  for (const row of version.rows) if (compareSemver(row.version as string, latest.version as string) > 0) latest = row;
  const installationId = input.installationId ?? (reservationTaken ? randomUUID() : reservation!);
  const idOwner = await q.query("SELECT tenant_id,instance_id FROM company_os_installations WHERE id=$1", [installationId]);
  if (idOwner.rowCount) throw new StoreError("installation_id_reused", 409);
  await q.query("UPDATE company_os_bundle_subscriptions SET requested_installation_id=COALESCE(requested_installation_id,$2),updated_at=now() WHERE id=$1", [subscription.id, installationId]);
  await q.query(
    "INSERT INTO company_os_installations(id,tenant_id,instance_id,package_id,desired_version_id,subscription_id,bundle_subscription_id,installation_state,subscription_state,entitled_at) VALUES($1,$2,$3,$4,$5,$6,$6,'entitled','active',now())",
    [installationId, input.tenantId, input.instanceId, input.modelId, latest.id, subscription.id],
  );
  return {
    installationId,
    subscriptionId: subscription.id,
    copyNumber: Number(subscription.copy_number),
    description: subscription.billing_description,
    bundleId: input.bundleId,
    modelId: input.modelId,
    versionId: latest.id as string,
    version: latest.version as string,
    packageDigest: latest.artifact_sha256 as string,
    publisherKeyId: (latest.publisher_key_id as string | null) ?? null,
    state: "entitled" as const,
    subscriptionState: "active" as const,
  };
}

/** After an accepted uninstall receipt: does any other installation still ride the bundle subscription? */
export async function otherInstallationsOnSubscription(bundleSubscriptionId: string, installationId: string, client?: Queryable) {
  const r = await db(client).query(
    "SELECT count(*)::int AS remaining FROM company_os_installations WHERE bundle_subscription_id=$1 AND id<>$2 AND installation_state NOT IN ('removed','failed')",
    [bundleSubscriptionId, installationId],
  );
  return Number(r.rows[0]?.remaining ?? 0);
}

export async function bundleSubscriptionForInstallation(installationId: string, client?: Queryable) {
  const r = await db(client).query(
    "SELECT s.id,s.billing_provider,s.provider_subscription_id,s.provider_customer_id,s.subscription_state,s.admin_ended_at,s.cancel_effective_at,s.stopped_at FROM company_os_installations i JOIN company_os_bundle_subscriptions s ON s.id=i.bundle_subscription_id WHERE i.id=$1",
    [installationId],
  );
  return (r.rows[0] as { id: string; billing_provider: string | null; provider_subscription_id: string | null; provider_customer_id: string | null; subscription_state: string; admin_ended_at: Date | string | null; cancel_effective_at: Date | string | null; stopped_at: Date | string | null } | undefined) ?? null;
}

/**
 * ST1: an agent uninstalled after its order or administrator-ended subscription already ended:
 * the uninstall request moved its mirror away from `cancelled`; the receipt puts it back, with
 * the subscription's stop date, so the billing acknowledgement can be signed.
 */
export async function mirrorEndedSubscriptionOnRemoved(installationId: string, subscriptionId: string, stoppedAt: string, client?: Queryable) {
  await db(client).query(
    "UPDATE company_os_installations SET subscription_state='cancelled',billing_stopped_at=COALESCE(billing_stopped_at,$3),updated_at=now() WHERE id=$1 AND bundle_subscription_id=$2 AND installation_state='removed'",
    [installationId, subscriptionId, stoppedAt],
  );
}

/**
 * The provider's cancellation at the period end, written to the subscription and its installations.
 * ST1: an administrator's end committed while the provider was asked wins: each statement re-checks
 * it, nothing is written, and the caller is told (`adminEnded`) so it answers with the store's end.
 */
export async function scheduleBundleCancellation(subscriptionId: string, effectiveAt: string, client?: Queryable) {
  await db(client).query(
    "UPDATE company_os_bundle_subscriptions SET subscription_state='cancel_at_period_end',cancel_effective_at=$2,updated_at=now() WHERE id=$1 AND admin_ended_at IS NULL AND subscription_state IN ('active','past_due','cancellation_pending_uninstall')",
    [subscriptionId, effectiveAt],
  );
  const mirrored = await db(client).query("UPDATE company_os_installations SET subscription_state='cancel_at_period_end',billing_cancel_effective_at=$2,updated_at=now() WHERE bundle_subscription_id=$1 AND EXISTS (SELECT 1 FROM company_os_bundle_subscriptions s WHERE s.id=$1 AND s.admin_ended_at IS NULL) RETURNING id", [subscriptionId, effectiveAt]);
  if (mirrored.rowCount) return { adminEnded: false };
  const row = (await db(client).query("SELECT admin_ended_at,subscription_state,cancel_effective_at,stopped_at FROM company_os_bundle_subscriptions WHERE id=$1", [subscriptionId])).rows[0];
  return row?.admin_ended_at ? { adminEnded: true, subscriptionState: row.subscription_state as string, effectiveAt: iso(row.subscription_state === "cancelled" ? row.stopped_at : row.cancel_effective_at) } : { adminEnded: false };
}

/** The CEO cancels a bundle nothing is installed from any more (the receipt-gated path handles the rest). */
export async function cancellableSubscription(tenantId: string, instanceId: string, subscriptionId: string, client?: Queryable) {
  const q = db(client);
  const r = await q.query("SELECT id,bundle_id,copy_number,billing_description,subscription_state,billing_provider,provider_subscription_id FROM company_os_bundle_subscriptions WHERE tenant_id=$1 AND instance_id=$2 AND id=$3", [tenantId, instanceId, subscriptionId]);
  const row = r.rows[0] as { id: string; bundle_id: string; copy_number: number; billing_description: string; subscription_state: string; billing_provider: string | null; provider_subscription_id: string | null } | undefined;
  if (!row) throw new StoreError("subscription_not_found", 404);
  if (!["active", "past_due", "suspended"].includes(row.subscription_state)) throw new StoreError(`subscription_state_mismatch:${row.subscription_state}`, 409);
  const active = await q.query("SELECT count(*)::int AS n FROM company_os_installations WHERE bundle_subscription_id=$1 AND instance_id=$2 AND installation_state NOT IN ('removed','failed')", [subscriptionId, instanceId]);
  if (Number(active.rows[0]?.n ?? 0) > 0) throw new StoreError("installations_still_active_uninstall_first", 409);
  return row;
}

/** The artifact bytes Old School uploaded for a version, when the store serves it itself. */
export async function storedArtifact(versionId: string, client?: Queryable) {
  const r = await db(client).query("SELECT artifact,artifact_bytes,artifact_sha256 FROM company_os_package_artifacts WHERE version_id=$1", [versionId]);
  const row = r.rows[0];
  if (!row) return null;
  return { bytes: Buffer.from(row.artifact as Buffer), digest: row.artifact_sha256 as string, length: row.artifact_bytes as number };
}
