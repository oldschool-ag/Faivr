# FAIVR ↔ Company OS marketplace lifecycle V1

This implementation is wire-compatible with the locked `faivr-marketplace-lifecycle.v1` Company OS contract. FAIVR owns catalog, checkout, entitlement, packages, subscription state, receipt acceptance, and billing acknowledgement. Company OS owns tenant-local activation, archive, uninstall effects, and customer data.

## Authentication

Enroll each appliance Ed25519 public key in `company_os_instance_keys`. Requests use the exact headers `X-FAIVR-Tenant-Id`, `X-FAIVR-Instance-Id`, `X-FAIVR-Key-Id`, `X-FAIVR-Timestamp`, `X-FAIVR-Nonce`, `Idempotency-Key` (mutations), and `X-FAIVR-Signature`.

The signature covers these exact UTF-8 bytes without a trailing newline:

```text
METHOD
EXACT_PATH_QUERY
lowercase_body_sha256_no_prefix
timestamp
nonce
tenantId
instanceId
idempotencyKey_or_empty
```

`keyId` selects the enrolled key but is not part of the canonical bytes. Empty bodies use SHA-256 of zero bytes. Durable embedded signatures use RFC 8785 canonical JSON with the top-level `signature` member omitted.

## V1 endpoints

- `GET /api/company-os/v1/catalog`
- `GET /api/company-os/v1/models/{modelId}`
- `GET /api/company-os/v1/models/{modelId}/versions/latest?companyOsVersion={semver}`
- `POST` and `GET /api/company-os/v1/checkout-sessions`
- `POST` and `GET /api/company-os/v1/installations`
- `GET /api/company-os/v1/installations/{id}/package`
- `POST /api/company-os/v1/activation-receipts`
- `GET /api/company-os/v1/updates`
- `POST /api/company-os/v1/archive-receipts`
- `POST /api/company-os/v1/uninstall-requests`
- `POST /api/company-os/v1/uninstall-receipts`
- `GET /api/company-os/v1/billing`

Identifiers use UUID for tenant, instance, installation, subscription, checkout session, receipt, and event. `modelId` matches `faivr.agent.<slug>`, version is SemVer, and `packageDigest` is `sha256:` plus 64 lowercase hexadecimal characters.

Installation state is persisted separately as `selected`, `payment_pending`, `entitled`, `downloading`, `installing`, `active`, `update_available`, `disabled`, `uninstall_pending`, `removed`, or `failed`. Subscription state is separately `checkout_pending`, `active`, `past_due`, `suspended`, `cancellation_pending_uninstall`, `cancel_at_period_end`, or `cancelled`.

Archive receipts must be `agent.archived`, keep billing `unchanged`, attest every locked archive effect, and retain historical data read-only. Uninstall receipts may report `completed`, `partial`, or `failed`, but FAIVR accepts only `completed` with every required verified effect true. Acceptance schedules period-end cancellation (`cancel_at_period_end`); only the later provider event moves the subscription to `cancelled`. FAIVR signs the billing acknowledgement with Ed25519.

## Operations

Apply `web/sql/company-os-marketplace.sql` only to an approved disposable/test Postgres database. Required secrets remain server-side: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `FAIVR_BILLING_SIGNING_PRIVATE_KEY`, `FAIVR_BILLING_SIGNING_KEY_ID`, and `FAIVR_PACKAGE_ORIGIN`. `FAIVR_PACKAGE_ORIGIN` must be the exact HTTPS origin used for immutable package artifacts; imports and downloads reject every other origin and redirects. `FAIVR_MAX_PACKAGE_BYTES` optionally changes the default 50 MiB download ceiling. This change does not authorize deployment, migration, or a live charge.

An isolated staged process-boundary run may set `FAIVR_STAGED_LOCAL_PROVIDERS=1`, `FAIVR_STRIPE_API_ORIGIN=https://127.0.0.1:<port>` (or TLS `localhost`/`::1`), and `FAIVR_STAGED_PROVIDER_CA_PATH` to an ephemeral local CA file to use a local Stripe-compatible provider double. The override is rejected in production, without the explicit staged flag and CA, over plaintext HTTP, or for any non-loopback host. It is not a live Stripe/test-account configuration.

Verify from `web/` with `npm test -- --run tests/company-os-marketplace.test.ts`, `npm run typecheck`, `npm run lint`, `npm run build`, and the built route-module method check described in the completion proof.

### Publishing real Company OS bundles

Company OS exports a signed sidecar manifest plus a content-addressed deterministic `.tar.gz`; it does not freeze or sign FAIVR's eventual hosting URL. The archive requires root `AGENT.md` and `agent-definition.json`, with optional files only below `skills/`, `tools/`, `workflows/`, `docs/`, and `assets/`. The signed manifest exhaustively hashes every regular member and binds the exact compressed digest and byte length. Links, devices, absolute/traversal paths, duplicate normalized paths, variable archive metadata, customer data, credentials, runtime memory, and caches are forbidden.

After an approved operator uploads the exact artifact, ingest it with `DATABASE_URL=... FAIVR_PACKAGE_ORIGIN=https://packages.example FAIVR_ARTIFACT_URL=https://packages.example/<immutable-object> node scripts/import-company-os-bundle.mjs /approved/export/manifest.json /approved/export/artifact.tar.gz`. The importer verifies the enrolled publisher Ed25519 content signature, strict manifest fields, compressed and expanded size bounds, every tar entry, exhaustive per-file hashes, artifact size/digest, managed root, signed positive monthly amount and price activation state, immutable version identity, configured artifact origin, and common embedded-secret patterns before a transaction publishes the package/version. An offline proof can use `FAIVR_VALIDATE_ONLY=1 FAIVR_PUBLISHER_PUBLIC_KEY_PATH=/approved/proof-public.pem` instead of `DATABASE_URL`. The importer never invents agent definitions or payloads. Actual catalog payload publication remains blocked until Company OS supplies its signed portable exports and the target Stripe price IDs; do not substitute FAIVR-authored sample payloads.

## The private Truchsess store (T6b)

Decision of 2026-09-29: for the next twelve months FAIVR is the Truchsess store, not a standalone marketplace. It is Old School's catalog of governed AI workers, installable on enrolled Truchsess appliances only. Payments are fiat, monthly, one price per function bundle, through the billing provider of the next section (Polar by default since T6b.1; Stripe stays as the second implementation). Escrow, per-task payment, task-based reputation and x402 are frozen: nothing behind `/api/company-os/**` reaches the chain, the fee module or the router (`web/tests/company-os-frozen-boundaries.test.ts` walks the import graph; the same directories carry an ESLint `no-restricted-imports` rule). There is no public listing, no review, no third-party publisher flow.

The [external Truchsess publisher specification](external-truchsess-publisher-spec.md) is a documentation-only proposal. It does not change this current boundary or make external publishing available.

### What FAIVR stores

| Table | Content |
| --- | --- |
| `company_os_publishers` | Old School's publisher key: key id derived from the key (`ed25519-` plus 16 hex of SHA-256 over the raw key), PEM, publisher id and name |
| `company_os_packages`, `company_os_package_versions` | one catalog entry per signed Truchsess export: package id, version, package digest, publisher key id, the signed manifest with the permission strings verbatim, the plain-language summary, and optional `functionLead` boolean |
| `company_os_package_artifacts` | the signed payload bytes when imported with `FAIVR_STORE_ARTIFACT_INLINE=1`; the download route serves them itself, no object store |
| `company_os_function_bundles`, `company_os_bundle_packages` | function bundles (name, description, Polar product id and/or Stripe price id, monthly amount) and their packages; at most one package whose latest signed version declares `functionLead: true` |
| `company_os_enrolment_codes` | the SHA-256 of every enrolment code, its tenant, label, expiry, the owner's email if given and, once used, the appliance it enrolled |
| `company_os_instance_keys` | enrolled appliances: tenant, instance, derived key id, public key, label, enrolled at, last contact |
| `company_os_bundle_subscriptions` | one row per paid function copy on one enrolled box: copy number, optional reserved installation id, receipt description, provider name and opaque ids, state and billing timestamps |
| `company_os_installations` | the installations of an appliance (package, version, state) riding a bundle subscription; the locked receipts and acknowledgements as before |

What FAIVR never receives from an appliance: run content, chats, files, knowledge, credentials. The lifecycle payloads carry appliance and package identifiers, the activation acknowledgement, the signed uninstall receipt and the "last contact" timestamp of each signed request.

### Publishing an entry (Old School)

1. Build the signed bundle on the build machine from the private agent-sources checkout (`build_local_install_bundle.py` in the product repository; T6a export gate, `approved_for_local_install`). It writes `<package>-<version>.truchsess-bundle.tar` and `<keyId>.pub`.
2. Register the publisher key once: `DATABASE_URL=... node scripts/company-os-store-admin.mjs enrol-publisher --public-key <keyId>.pub --publisher-id old-school --name "Old School AG"`.
3. Create the function bundle with the Polar product the CEO created in the Polar dashboard (sandbox first; see "Billing through Polar" below): `node scripts/company-os-store-admin.mjs create-bundle --id design-review --name "Design review" --description "..." --amount-cents 4900 --currency chf --polar-product <product id>`. Without the active provider's reference the bundle is listed but Subscribe is refused (`polar_product_not_configured`, or `stripe_price_not_configured` with `--stripe-price` under the Stripe provider). Change it later with `set-price`.
4. Import the bundle file and attach it to the bundle: `DATABASE_URL=... FAIVR_PACKAGE_ORIGIN=https://<store host> FAIVR_STORE_ARTIFACT_INLINE=1 FAIVR_STORE_BUNDLE=design-review node scripts/import-company-os-bundle.mjs <package>-<version>.truchsess-bundle.tar`. The importer verifies the publisher signature against the enrolled key, every archive member, the exhaustive content hashes, the managed root and the price state; the permission strings are stored verbatim in the declared order (the appliance owns the closed vocabulary and re-validates them at install).
5. Issue an enrolment code for the appliance: `node scripts/company-os-store-admin.mjs issue-code --label "CEO appliance" --days 14 --owner-email <the owner's email>`. The code is printed once; only its hash is stored. The owner email is optional; when given it pre-fills the billing provider's checkout for that owner. Hand the code to the CEO out of band.
6. `node scripts/company-os-store-admin.mjs list` shows bundles, packages, appliances, subscriptions and codes.

### The appliance's calls

| Route | Signed by the appliance key | Effect |
| --- | --- | --- |
| `POST /api/company-os/v1/enrol` | no (the one-time code and the appliance public key) | registers the appliance under its derived key id; returns tenant, instance, key id, FAIVR's billing signing key and the publisher keys |
| `GET /api/company-os/v1/store/catalog` | yes | bundles, packages, prices, and `entitlements`: the paid copies on this appliance with their installation ids; the legacy `subscription` member remains the copy-1 view; a lead package version carries `functionLead: true`, while false or absent is omitted |
| `POST /api/company-os/v1/store/checkout-sessions` | yes | creates one separately priced copy subscription (`checkout_pending`) and the checkout at the billing provider; returns the hosted URL the CEO opens in the browser |
| `GET /api/company-os/v1/store/subscriptions?subscriptionId=\|bundleId=[&customerPortal=1]` | yes | the state the provider's webhook mirrored (`checkout_pending`, `active`, `past_due`, `cancel_at_period_end`, `cancelled`); with `customerPortal=1` also a fresh, short-lived `customerPortalUrl` to the provider's customer portal (T6b.1; absent before a purchase) |
| `POST /api/company-os/v1/store/installations` | yes | an `entitled` installation of one package of a subscribed bundle |
| `GET /api/company-os/v1/installations/{id}/package` | yes | the signed payload with digest, publisher key id, publisher signature and manifest headers |
| `POST /api/company-os/v1/activation-receipts`, `uninstall-requests`, `uninstall-receipts`, `GET /billing` | yes | unchanged from V1; an accepted uninstall receipt for the last package of a bundle schedules the cancellation at the provider at period end |
| `POST /api/company-os/v1/store/subscriptions/cancel` | yes | cancels a subscribed bundle nothing is installed from |

For a signed Store catalog bundle face, `image.sha256` is exactly 64 lowercase hexadecimal characters (no `sha256:` prefix). `image.url` is the same-origin path `/api/company-os/v1/catalog-images/<sha256>.webp`; the appliance verifies the downloaded WebP bytes against that digest. Public FAIVR pages keep their separate absolute image URLs and `sha256:`-prefixed metadata.

The provider's webhook events are mapped to the same seven states by `web/lib/companyOs/billing/events.ts`; the Polar and Stripe mappings are listed in the next section. A past-due bundle refuses new installations.

Environment in addition to the V1 variables: `FAIVR_BILLING_SIGNING_PUBLIC_KEY` (the PEM the appliance receives at enrolment to verify billing acknowledgements) and the billing provider's variables of the next section. The pages the provider returns the owner to are `/store/checkout/success` ("Payment received, go back to your appliance", nothing else) and `/store/checkout/cancel`.

Verify from `web/`: `npm test` (the store lifecycle against pg-mem with signed requests and both providers' fixtures, the importer on a generated bundle file, the frozen-boundary walk), `npm run typecheck`, `npm run lint`, `npm run build`.

## Billing through Polar (T6b.1)

Decision of 2026-09-30: billing goes through Polar (polar.sh), merchant of record. Polar collects VAT and sales tax and issues the invoices; FAIVR only mirrors subscription state. The T6b Stripe code was not thrown away: it sits behind the billing-provider interface (`web/lib/companyOs/billing/`) as the second implementation with its tests. Polar is the default. Nothing in this slice needs a Stripe account.

### The interface

`web/lib/companyOs/billing/provider.ts` names exactly the five operations the store needs: create one checkout for one function bundle and one appliance (returns the URL the browser opens and the provider's checkout id), read one subscription, cancel at the period end, verify and parse a webhook into one small provider-neutral event (subscription id, appliance id and bundle id from the metadata, the new state, the period end), and build the owner's customer-portal link. `polar.ts` and `stripe.ts` implement it; `index.ts` selects by `FAIVR_BILLING_PROVIDER` (`polar` or `stripe`, default `polar`). The subscription state machine (`privateStore.ts`) is the single source of truth; the provider's objects are stored as opaque ids next to it (`billing_provider`, `provider_checkout_id`, `provider_subscription_id`, `provider_customer_id`). At server start (`web/instrumentation.ts`) the store logs one line naming the provider and its environment; with a provider whose credentials are missing the line says which variables, and every store route answers 503 `billing_provider_not_configured:<provider>:<variables>` until they are set.

Polar's API is date-versioned. This integration is pinned to `2026-10` (`Polar-Version: 2026-10` on every request; the version that becomes Current on 1 October 2026 and is supported into 2027). The webhook endpoint must be created with the same `api_version`. Upgrading the version is a code change (`POLAR_API_VERSION` in `billing/config.ts`) plus the endpoint's `api_version` in the Polar dashboard.

### Set Polar up once (Old School)

Sandbox first. Everything below is in the Polar dashboard of the **sandbox** organization at `https://sandbox.polar.sh` (production later has its own organization, tokens and secrets at `https://polar.sh`).

For F12, enable **Organization Settings → Subscriptions → Allow multiple subscriptions** in both organizations: once at `https://sandbox.polar.sh` for sandbox and separately at `https://polar.sh` for live. Polar's current subscription documentation says customers are limited to one active subscription per organization by default and names that exact navigation and toggle: [Polar, “Can a customer have more than one active subscription?”](https://polar.sh/docs/features/subscriptions/introduction#can-a-customer-have-more-than-one-active-subscription). The pinned 2026-10 OpenAPI also names `AlreadyActiveSubscriptionError` and `subscription_settings.allow_multiple_subscriptions`. Do not infer that configuring sandbox changes live; they are separate organizations.

| Step | Where in the Polar dashboard | What goes where |
| --- | --- | --- |
| 1. Organization | `sandbox.polar.sh/start`: create a user and an organization (or **Go to sandbox** from the organization switcher of the production dashboard) | the organization id, shown in the organization's **Settings** (copy it into `POLAR_ORGANIZATION_ID`) |
| 2. Access token | **Settings**, scroll to **Developers**, **New Token**: name it `faivr-store`, set an expiry, select the scopes `checkouts:write`, `subscriptions:read`, `subscriptions:write`, `customer_sessions:write`, `customers:read`, `products:read` | the token (`polar_oat_...`) shown once, into `POLAR_ACCESS_TOKEN` |
| 3. Webhook endpoint | **Settings**, **Webhooks**, **Add Endpoint**: URL `https://<store host>/api/company-os/v1/billing/polar/webhook`, format **Raw**, API version `2026-10`, events `subscription.created`, `subscription.active`, `subscription.updated`, `subscription.canceled`, `subscription.uncanceled`, `subscription.revoked`, `subscription.past_due`, `subscription.cycled`, `order.paid` | the endpoint's secret (`whsec_...`, generated by Polar) into `POLAR_WEBHOOK_SECRET` |
| 4. One product per function bundle | **Products**, **New Product**: name = the bundle name, billing **Subscription**, interval **Monthly**, one fixed price in the bundle's currency | the product id (product menu, **Copy Product ID**) into the catalog entry: `node scripts/company-os-store-admin.mjs create-bundle ... --polar-product <product id>` (or `set-price --id <bundle> --polar-product <product id>`) |
| 5. Environment | Vercel project, **Settings**, **Environment Variables** (Preview for the sandbox) | `FAIVR_BILLING_PROVIDER=polar`, `POLAR_ENVIRONMENT=sandbox`, `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_ORGANIZATION_ID` |

Redeploy after step 5 and read the start line `[faivr-store] billing provider polar (sandbox, API 2026-10, https://sandbox-api.polar.sh)` in the function logs.

### Test one purchase end to end (sandbox)

1. On the appliance: Administration, Packages, Store, **Subscribe** on the bundle. The store creates the Polar checkout (`POST /v1/checkouts/` with `products: [<product id>]`, `external_customer_id` = the owner's tenant id, `customer_email` if the enrolment code carried one, `metadata` with `faivr_subscription_id`, `faivr_tenant_id`, `faivr_instance_id`, `faivr_bundle_id`, `success_url` = `/store/checkout/success`, `return_url` = `/store/checkout/cancel`) and the appliance shows **Open the payment page**.
2. In the browser, on Polar's page: card `4242 4242 4242 4242`, any future expiry, any CVC, any name and email (the sandbox charges nothing). Polar returns the browser to "Payment received, go back to your appliance".
3. Polar delivers `subscription.created` (a refresh, nothing changes), `subscription.active` (the store activates the bundle subscription: its row is found by the checkout id the store recorded, and the metadata must agree) and `order.paid`. The appliance's poll shows **active** within a few seconds; **Install** becomes available. **Settings**, **Webhooks**, the endpoint's **Deliveries** page shows each delivery and its 202.
4. Install the package; run one task.
5. Cancellation, two ways: **Uninstall** the last package of the bundle on the appliance (the store patches the Polar subscription with `cancel_at_period_end: true`; Polar sends `subscription.canceled`, the appliance shows "cancels <period end>") or cancel in Polar's customer portal (**Manage subscription** on the appliance opens it; the same event follows). At the period end Polar sends `subscription.revoked`: the appliance's poll shows **subscription ended** and the T6b uninstall-with-receipt path applies exactly as with Stripe. To see the end without waiting a month, revoke the subscription in the dashboard (**Sales**, **Subscriptions**, the subscription, **Revoke**): Polar sends `subscription.canceled` and `subscription.revoked` at once and the store ends the subscription immediately.
6. Redelivery: **Deliveries**, **Redeliver** on any event answers 202 `replayed` and changes nothing (the `webhook-id` is recorded).

### Events and states

| Polar event | Store state |
| --- | --- |
| `subscription.active`, `order.paid` (of a subscription) | `active` (from `checkout_pending` by the checkout id, or back from `past_due`) |
| `subscription.canceled` | `cancel_at_period_end` with the date from `ends_at`; an immediate revocation (status `canceled`, `ended_at` set) ends it at once |
| `subscription.revoked` | `cancelled` (billing stopped; the appliance sees "subscription ended") |
| `subscription.uncanceled` | back to `active`, the cancellation date cleared |
| `subscription.past_due` | `past_due` (new installations refused; Polar retries the charge for up to 21 days) |
| `subscription.updated`, `subscription.created`, `subscription.cycled` | a refresh of the known fields (period end, past due and back), never a state source of its own; never activates a pending checkout, never ends a subscription |
| anything else | verified, recorded, ignored |

Stripe's mapping (unchanged from T6b, `web/app/api/company-os/stripe/webhook/route.ts`): `checkout.session.completed` activates; `customer.subscription.deleted` or `updated` with `canceled` stops billing; `invoice.payment_failed` and `updated` with `past_due`/`unpaid` mark past due, `active` brings it back.

### What goes to Polar, what stays

To Polar: the owner's account id (the store tenant id, as Polar's `external_customer_id`: one Polar customer per owner, any number of appliances) and, if given at `issue-code`, the owner's email; the bundle id, the appliance (instance) id, the tenant id and the store's subscription id in the checkout metadata; the payment itself, entered by the owner on Polar's page. Never package contents, never run data, never anything from the appliance. Card data lives at Polar (and its processor) only.

F12 also sends the copy number and the persisted Store billing description in metadata. Polar documents that checkout metadata is copied to the resulting order and subscription. The Store/box API returns that `description` in the checkout response **before** the customer follows `hostedUrl`, and repeats it in catalog entitlements, subscription reads, installation responses, and cancellation responses.

**Known Polar limitation — acceptance item not met on Polar-hosted surfaces:** with one unchanged Polar product and price, Polar 2026-10 has no supported per-checkout product-name, product-description, order-description, subscription-description, or receipt-line override. Consequently `Design review — second copy` / `Design review — copy 3` cannot be shown on both the hosted Polar checkout and Polar receipt. The hosted checkout and receipt show the configured function product name; the copy-specific text remains visible in the Store/box API and available to FAIVR/Polar internally as copied checkout metadata.

This is not solved by the adjacent Polar fields:

- `metadata` is copied to the resulting order/subscription but is not a customer-facing checkout or receipt description. Polar's product documentation likewise says product metadata is not shown to customers.
- `custom_field_data` only pre-fills custom fields already attached to the product; Polar documents those values as checkout form inputs and dashboard/API data on orders/subscriptions, not receipt lines. It would also add an editable form field rather than change the product description.
- `prices` creates ad-hoc prices for the selected product, but exposes no line-label/name/description override and is unnecessary because each copy uses the same catalog price.
- Product `name` and `description` can be changed only on the shared product. Polar's hosted checkout renders `checkout.product.name`/`description`; changing the shared product for one checkout would affect all checkouts and would not provide a safe per-copy identity.
- Polar's receipt renderer builds every line from `OrderItem.label`; checkout-created fixed-price items default that label to the shared `product.name`. The checkout API exposes no `OrderItem.label` input.

Authoritative Polar evidence, captured 2026-10-17 from Polar commit `3f9d6f101a55a0b660914191dcae4ec37bce2030` (2026-10-16): [2026-10 `CheckoutCreate` schema](https://github.com/polarsource/polar/blob/3f9d6f101a55a0b660914191dcae4ec37bce2030/sdk/typescript/src/2026-10/models.ts#L6838-L7005), [custom-field behavior](https://github.com/polarsource/polar/blob/3f9d6f101a55a0b660914191dcae4ec37bce2030/docs/features/custom-fields.mdx#L59-L94), [product metadata and checkout description](https://github.com/polarsource/polar/blob/3f9d6f101a55a0b660914191dcae4ec37bce2030/docs/features/products.mdx#L185-L201), [checkout order-item label construction](https://github.com/polarsource/polar/blob/3f9d6f101a55a0b660914191dcae4ec37bce2030/server/polar/models/order_item.py#L68-L118), and [receipt line rendering](https://github.com/polarsource/polar/blob/3f9d6f101a55a0b660914191dcae4ec37bce2030/server/polar/receipt/generator.py#L142-L150).

At FAIVR: the state machine and Polar's opaque ids (checkout, subscription, customer), the verified webhook payloads with their `webhook-id` for idempotency.

## F12 paid-copy identity and T106 box contract

Each function subscription is identified by `(tenantId, instanceId, bundleId, copyNumber)`. `tenantId` is the enrolled owner, `instanceId` is the enrolled box, and `copyNumber` is a positive integer local to that function on that box. Existing rows migrate as copy 1; the existing `subscription` catalog member and selector-free calls remain copy-1 compatibility behavior. A customer pays the same product price for every box and every copy.

T106 must use these calls:

1. `GET /api/company-os/v1/store/catalog`: read `bundles[].entitlements[]`. Each paid entry is `{ subscriptionId, copyNumber, description, state, installationIds, cancelEffectiveAt }`. `installationIds` contains only installations on that exact paid copy.
2. `POST /api/company-os/v1/store/checkout-sessions`: send the signed V1 envelope plus `bundleId` and **one** selector: `copyNumber` for a numbered copy, or a client-generated UUID `installationId` to reserve the next copy for that installation. Omitting both is legacy copy 1; sending both is invalid. The answer adds `{ subscriptionId, copyNumber, installationId, description }` and retains the existing checkout fields.
3. `POST /api/company-os/v1/store/installations`: send `bundleId`, `faivrAgentModelId`, and the returned `subscriptionId`; send the reserved `installationId` when checkout used one, for the agent it was reserved for, and a fresh `installationId` for every other agent of the copy (F25, below). `copyNumber` is an accepted alternative selector. The response repeats `subscriptionId`, `copyNumber`, and `description`.
4. `GET /api/company-os/v1/store/subscriptions`: use `subscriptionId`, `installationId`, or `bundleId&copyNumber=N`. `bundleId` alone means copy 1 for compatibility.
5. `POST /api/company-os/v1/store/subscriptions/cancel`: send the exact `subscriptionId`. Only that copy's Polar subscription and installations change state.

#### F25: one installation per agent of a copy

A function can have several agents (a lead and its roles). The copy is the subscription; each agent of the copy is one installation with its own `installationId`:

- A checkout's reserved `installationId` belongs to the one installation it was reserved for (T106: the copy's lead). It is used once.
- Every other agent of the copy sends its own fresh UUID with the copy's `subscriptionId` (or `copyNumber`). Without an id, the store uses the reservation while it is still free and otherwise makes a new id.
- Refused with 409: an id that is already an installation (`installation_id_reused`), an id another live copy of the box reserved (`installation_scope_mismatch`), and a second live installation of the same agent on the same copy (`package_already_installed:<id>`, which names the unfinished one the box can take over).

Before F25 the reservation (or, for copy 1, the id of the copy's first installation) was reused for every later agent, so the second agent of any copy was refused with `installation_id_reused` (box 1, 22 Oct 2026). No data migration is needed: existing rows keep their ids.

Webhooks activate by provider checkout id and, when present, must also match subscription id, tenant id, instance id, and copy number. A webhook for one box or copy cannot activate another. Rollout order is: apply `20261017_f12_paid_copies.sql`; enable Polar's setting independently in sandbox/live before accepting second subscriptions there; deploy the Store API; then release T106's new selectors and entitlement rendering. Roll back application code only after preventing new F12 calls; do not remove the additive columns or indexes while any copy-numbered rows exist.

### Subscriptions by order (ST1)

Old School can give a box a function without any checkout: the customer is billed by invoice. The billing provider is never asked, on any step below.

1. Grant: `DATABASE_URL=... node scripts/company-os-store-admin.mjs grant-by-order --tenant <tenant id> --instance <box id> --bundle <function> --start 2026-11-30 [--end 2027-11-30] [--copy 1] --by "<your name>" [--note "order 2026-11"]`. The box ids are in `list` (appliances). The grant is an `active` subscription with `billing_provider` `invoice`: the box installs from it exactly as after a paid checkout ("Install all", office mode included). The start is the day invoice billing starts; it may lie ahead, so the office can be prepared before the contract starts. The end date, if given, ends the subscription on that day. One live subscription per function copy: a second grant, or a grant while a paid one is live, is refused and names the live one.
2. End: `node scripts/company-os-store-admin.mjs end-subscription --subscription <id> --grace-days 14 --by "<your name>" [--reason "..."]`. During the grace the subscription is `cancel_at_period_end`: installed agents keep working, the box shows the end date, nothing new is installed. After the grace the store makes it `cancelled` and the box stops the function (no new tasks; the agent's workspace and history stay). A grace of 0 ends it at once. For a Polar subscription (the January move ends the sandbox ones) add `--provider-not-told`: the store ends it, Polar is not asked (cancel it in the Polar dashboard if it should stop there too), and from then on Polar's events no longer change it.
3. Sell only by order: `node scripts/company-os-store-admin.mjs sell-by-order --id <function> --by-order yes`. The catalog then says `buyable: false`, `purchase: "order"` and a checkout is refused (`bundle_sold_by_order_ask_old_school`). A function without the active provider's product says the same, so the box can show "Ask Old School" instead of Subscribe; older boxes keep showing "Subscribe (no price yet)", disabled, because `priceConfigured` is false too.
4. Look: `node scripts/company-os-store-admin.mjs orders` lists the invoice subscriptions and the ones an administrator ended, with their audit lines. Every grant and end writes one line naming the administrator (`company_os_subscription_audit`); the store writes one when a date ends a subscription (administrator `store`).

What the box sees: the catalog's `subscription` and the subscription view carry `billing` (`invoice` or `provider`) and `endsAt` (an order's end date). The box's own Cancel on an invoice subscription is refused with `subscription_by_order_ask_old_school`; Manage subscription gets no portal link. Uninstalling the last agent of an invoice subscription leaves it active (Old School ends it by order). Dates are applied before the store answers a box (catalog, subscription view, install) and every 15 minutes by the reconcile cron. Rollout: the deploy applies `20261126_st1_subscription_by_order.sql` before the build (`web/vercel.json`, `migrate:store`): additive columns, one table, one index; nothing to roll back by hand.

### Plans and invoices (ST1)

The CEO's final price structure of 26 Nov 2026. Every value is data entered with the store admin command: the store's code holds no price, allowance, discount, rate or VAT rate. The box's Plan and costs page reads the same lines from the store (`GET /api/company-os/v1/store/plan?month=YYYY-MM`, signed by the box), so the page and the invoice always agree.

Per box and month, all plus VAT:
- **Box:** the plan's box price (today CHF 100), with what the box includes listed under it. Optional: a customer on its own hardware (a device or a server) has no box line (`assign-plan --own-hardware`).
- **Workflow:** one line per workflow at its list price (today CHF 179 each). Each workflow includes an AI provider allowance in USD (today USD 30 per month); the allowances of a box's workflows add up (two workflows: USD 60). A box always has at least one workflow. The developer workflow (internal name Bob) is a workflow like the others.
- **Single agent:** one line per agent at its list price (today CHF 59 to 149, see the first setup below). Every function in the store can be bought alone as a single agent, except Software delivery (Bob), which is sold only as the developer workflow. An agent has no AI allowance of its own: it uses the box's pool. An agent's price may never be above a workflow's: the store refuses it (`agent_price_above_workflow_price`) when a price or kind is set and when an agent is granted.
- **Early bird:** the first 50 paying customers (box and own-hardware customers count alike; marked boxes never count) get the first workflow at 50 percent, as its own discount line ("Early bird: Customers 50% off", CHF -89.50). It is kept for as long as the customer stays, also when the plan changes later. Further workflows are at full price.
- **Top-ups:** one-time CHF lines that add USD allowance at the plan's top-up rate (today USD 1 per CHF 1).
- **Never per person:** a workflow or agent is priced per box, whatever the number of users.

Results today (net, before VAT):

| Customer | Normal | Early bird (customers 1 to 50) |
| --- | ---: | ---: |
| Box and one workflow | CHF 279.00 | CHF 189.50 |
| Own hardware and one workflow | CHF 179.00 | CHF 89.50 |

Rules:
- **What a box keeps.** A workflow or agent granted by order keeps the price, currency, kind and AI allowance it was granted with; a later change to the catalog entry applies only to later grants. A box keeps its box price, its early bird and the workflows its plan granted when it got the plan.
- **Customer numbers.** A box that gets a plan gets the highest customer number ever given on that plan plus one, marked boxes included, so a number is never given again. A box that held the plan before gets its old number, box price and early bird back. Customers are counted per plan and per box.
- **Early-bird places.** The early bird is decided by counting, not by the number: a new paying box gets it while fewer than 50 unmarked boxes hold it, decided in the same step as its number (two boxes at once never both take the last place). A box marked later frees its early-bird place, never its number. Taking a mark off again gives the box back its number and its early bird, even when all 50 places are held then.
- **Boxes that never count.** An administrator marks a test box or one of Old School's own boxes (`mark-box`; no box request can). A marked box gets no customer number, is shown the terms the next customer would get, and is left out of `invoice-csv` (`--include-not-invoiced` shows it). Set the mark before `assign-plan`: the customer number is given at that moment. A box marked later stops counting and is no longer invoiced, and its number is not given again.
- **At least one workflow.** A plan that grants no workflow cannot be assigned (`box_needs_a_workflow`); an agent needs a workflow on the box (`agent_needs_a_workflow_on_the_box`); the last workflow of a running plan is not ended alone (`last_workflow_end_the_plan_instead`): end the plan with `end-plan`. A workflow counts only if it runs as long as the plan: one with an earlier end of its own (an order ending 15 Jan under an open plan) does not, so give the plan the same end or the workflow no end.
- **VAT.** The Swiss rate is data by the day it applies from (`set-vat-rate`, the first command below); a month uses the rate in force on its first day. Without one, `invoice-csv` refuses the month, and the box's Plan and costs page says that the month's costs are not ready yet. The box still gets its AI allowance. Each box gets a net subtotal, the VAT (on the net subtotal, rounded to the cent) and the total.
- **Billing by days.** Billing starts with the first month and is counted in days. Every monthly line that runs only part of a month (box, workflow, agent, early-bird discount; the first month, the last month, a change of plan, an end and a new start) is billed as price x days it ran / days in the month, rounded to the cent, and so are the workflows and agents on a plan. The USD AI allowance does not follow the days: each workflow gives its whole monthly allowance in every month it runs (AI1, below). A day counts from the day a line starts up to the day it ends (that day not included). The note says "30 of 31 days". Free months stay possible as data (0 below).
- **Uninstalled workflows and agents.** One billed by invoice keeps billing after the client uninstalls it, until Old School ends it. When a client uninstalls one, end it the same day with `end-subscription --subscription <id> --grace-days 0 --by "<your name>"` (the last workflow: `end-plan`).

**First setup after the merge.** The CEO's decisions of 26 Nov, as commands the CEO runs one at a time, in this order. Every command runs in one transaction: it is done completely or not at all, and a refused command changes nothing. Check the ids with `node scripts/company-os-store-admin.mjs list` first; the ones below are the store's. Replace `<your name>` with your name.

Every function in the store can be bought alone as a single agent, except Software delivery (Bob), which is sold only as the developer workflow. The store refuses an agent priced above the cheapest workflow. The migration leaves every existing function a workflow at its 8 Oct price until it is told otherwise, so step 3 sets all new prices first, while there is no agent yet, and step 4 turns the functions into agents from the cheapest to the dearest. In that order no step is refused.

1. VAT rate (without it no month can be invoiced):

```
node scripts/company-os-store-admin.mjs set-vat-rate --from 2024-01-01 --percent 8.1 --by "<your name>"
```

2. Workflows, CHF 179 each with USD 30 of AI use per month. Add each workflow's agents with `add-package`.

```
node scripts/company-os-store-admin.mjs create-bundle --id customers --name "Customers" --description "..." --amount-cents 17900 --kind workflow --ai-allowance-usd 30 --by "<your name>"
node scripts/company-os-store-admin.mjs set-price --id software-delivery --amount-cents 17900
node scripts/company-os-store-admin.mjs set-bundle-kind --id software-delivery --kind workflow --ai-allowance-usd 30 --by "<your name>"
```

3. Single-agent list prices, CHF per box per month plus VAT:

| Function | CHF | Command |
| --- | ---: | --- |
| Pricing and business models | 59 (was 49) | `set-price --id pricing-and-business-models --amount-cents 5900` |
| Product ownership (Alden) | 79 (was 249) | `set-price --id product-ownership --amount-cents 7900` |
| Strategy and challenge | 79 | `set-price --id strategy-and-challenge --amount-cents 7900` |
| Visibility in AI search | 79 | `set-price --id visibility-in-ai-search --amount-cents 7900` |
| Marketing planning | 99 | `set-price --id marketing-planning --amount-cents 9900` |
| Design review | 99 | `set-price --id design-review --amount-cents 9900` |
| Company mail (Penn) | 149 | `set-price --id company-mail --amount-cents 14900` |
| Website care | 149 | `set-price --id website-care --amount-cents 14900` |

```
node scripts/company-os-store-admin.mjs set-price --id pricing-and-business-models --amount-cents 5900
node scripts/company-os-store-admin.mjs set-price --id product-ownership --amount-cents 7900
node scripts/company-os-store-admin.mjs set-price --id strategy-and-challenge --amount-cents 7900
node scripts/company-os-store-admin.mjs set-price --id visibility-in-ai-search --amount-cents 7900
node scripts/company-os-store-admin.mjs set-price --id marketing-planning --amount-cents 9900
node scripts/company-os-store-admin.mjs set-price --id design-review --amount-cents 9900
node scripts/company-os-store-admin.mjs set-price --id company-mail --amount-cents 14900
node scripts/company-os-store-admin.mjs set-price --id website-care --amount-cents 14900
```

4. The same functions become single agents (no AI allowance of their own), cheapest first:

```
node scripts/company-os-store-admin.mjs set-bundle-kind --id pricing-and-business-models --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id product-ownership --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id strategy-and-challenge --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id visibility-in-ai-search --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id marketing-planning --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id design-review --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id company-mail --kind agent --by "<your name>"
node scripts/company-os-store-admin.mjs set-bundle-kind --id website-care --kind agent --by "<your name>"
```

5. The plan with the early-bird rule (customers 1 to 50, first workflow 50 percent off), the box price and the top-up rate, and the workflow it grants:

```
node scripts/company-os-store-admin.mjs define-plan --id truchsess --name "Truchsess box" --box-chf 100 --early-bird-customers 50 --early-bird-percent 50 --early-bird-note "Early bird" --top-up-usd-per-chf 1 --free-months 0 --prices-exclude-vat yes --includes "Setup in our office|Updates of agents, system and AI|Safety copies|Support|2 years warranty on the box" --by "<your name>"
node scripts/company-os-store-admin.mjs plan-function --plan truchsess --bundle customers --granted yes --by "<your name>"
```

6. Marks, before any of these boxes gets a plan: box 1 and box 2 are Old School's own, each test user's box is a test box (one command per test box):

```
node scripts/company-os-store-admin.mjs mark-box --tenant <tenant id> --instance <box 1 id> --as old-school --note "box 1" --by "<your name>"
node scripts/company-os-store-admin.mjs mark-box --tenant <tenant id> --instance <box 2 id> --as old-school --note "box 2" --by "<your name>"
node scripts/company-os-store-admin.mjs mark-box --tenant <tenant id> --instance <test user box id> --as test --note "<test user>" --by "<your name>"
```

7. Check, then give boxes their plan (`--own-hardware` for a customer on its own device or server), add workflows and agents per box, and print the month:

```
node scripts/company-os-store-admin.mjs plans
node scripts/company-os-store-admin.mjs list
node scripts/company-os-store-admin.mjs assign-plan --tenant <tenant id> --instance <box id> --plan truchsess --start 2026-12-01 --by "<your name>"
node scripts/company-os-store-admin.mjs assign-plan --tenant <tenant id> --instance <own server id> --plan truchsess --start 2026-12-01 --own-hardware --by "<your name>"
node scripts/company-os-store-admin.mjs grant-by-order --tenant <tenant id> --instance <box id> --bundle pricing-and-business-models --start 2026-12-01 --by "<your name>"
node scripts/company-os-store-admin.mjs add-invoice-line --tenant <tenant id> --instance <box id> --month 2027-01 --kind ai-top-up --amount-chf 20 --by "<your name>"
node scripts/company-os-store-admin.mjs invoice-csv --month 2026-12 > invoices-2026-12.csv
```

**Until ST2: no agent twice, and order only.** Never grant a function whose agent is already on the box in another function (Company mail on a box with Customers puts Penn on it twice and bills him twice; the store does not refuse it until ST2). And every function stays sold by order, no checkout, on client boxes until Polar goes live: `sell-by-order --id <function> --by-order yes` for each function in `list`. The Product workflow (Alden with Bob and Otto) comes with ST2; until then a client box gets Customers, Developer and single agents only.

**Office prep: the box's AI budget.** Once a box's OpenRouter key is registered with the store (AI1, below), the store sets the key's limit itself; do not change that key's limit on openrouter.ai any more (the day's sync puts it back). Until the box reads `aiAllowance` from the store (box task AI1c), also set the box's Budget panel by hand (Administration tab, "Managed by Old School"): the monthly limit, the same amount in CHF at the contract rate, within the key's limit. For a box whose key is not registered, set the key's limit by hand as before: USD 30 for each workflow it holds plus the USD of the month's top-ups, on openrouter.ai under Keys or with `services/workflow-spine/scripts/openrouter_appliance_keys.py set-limit --appliance <box id> --limit-usd <amount>` in the truchsess repository.

### AI allowance and top-ups (AI1)

A client box's AI use is paid by Old School through the box's own OpenRouter key. Its limit in USD is the hard stop: when it is used up, OpenRouter refuses new AI work until the next month's allowance or a top-up. A box on the ledger (below) has a key with no monthly reset, whose limit counts its lifetime usage; a box not on the ledger yet keeps a key reset on the 1st at 00:00 UTC.

- **The allowance.** Each workflow of the box's plan gives its whole monthly allowance (USD 30) in every month it runs, also in its first and last month; the invoice still counts the days. Single agents give none. Top-ups bought this month add theirs. The store sets the key's limit to this sum (on the ledger: added to the key's usage at the period's start, no reset; otherwise reset monthly).
- **Who sets it.** The store, with the OpenRouter management key (a store secret the CEO enters in Vercel as `OPENROUTER_MANAGEMENT_KEY`; never in chat, a file or the repository). Twice a day (00:17 and 23:47 UTC, `/api/cron/ai-allowance`) every registered box's limit is set to its allowance. In the last half hour of a month (the evening run, or an `ai-limit-sync` by hand from 23:30 UTC) the key of every box whose plan holds no day of the next month is stopped (a monthly key to 0, a ledger key at its usage) and the box is offered no top-up, before OpenRouter's monthly reset at 00:00 could give it a fresh month; at a top-up, at once. A box that never had a plan (an office box before its contract starts) keeps its key as Old School made it; a plan starting later in a month gives that month's full allowance from the 1st, like every first month. A plan runs in a month when it holds a whole day of it. A box whose plan has ended is stopped from the next month in which its plan holds no day (on the ledger at its usage, with its unused top-ups lapsing; otherwise limit 0). A key replaced by a new one (`register-ai-key` with a new hash) is set to 0 at once; that needs the management key typed at a hidden prompt, on every box but a marked one (`ai_key_replace_needs_management_key` otherwise; a key already deleted at OpenRouter counts as stopped when the same management key reads the new key); a key taken off (`unregister-ai-key`) is set to 0 by the next day's sync, or at once with `--revoke` (a box given back). Test boxes and Old School's own boxes (`mark-box`) are never touched.
- **Top-ups carry over (CEO, 1 Dec 2026).** Each month the box uses its included allowance first (USD 30 per workflow; it does not carry over), then its top-up balance. An unused top-up stays on the box into the following months. When the contract ends, the unused top-up balance lapses to Old School: no refund, no payout; the store records the amount and the date (`company_os_ai_top_up_lapses`). Top-ups are invoiced in the month they are bought.
- **A client who signs again in the month their contract ended (supervisor, 1 Dec).** Once the day's job has stopped the box's key, the box takes a new key only from the 1st of the next month; the office tells the client: "Your box gets its AI again on the 1st of next month; until then it runs without AI, and the AI credit left from your earlier contract is not carried over."
- **How the store counts it (the ledger).** A box on the ledger has a key with no monthly reset at OpenRouter. At its first sync in a month the store reads the key's lifetime usage: the spend of the period that ended is paid from that month's allowance first, then from the top-up balance; the rest carries into the new period. The key's limit is always its usage at the period's start plus this period's allowance, balance and top-ups. What the key used on the 1st before that sync (OpenRouter's count for the month) belongs to the new month: the period that ended is settled at where the key stood on the 1st. A failed sync at the month change leaves the old limit in place (the box can spend no more than it had) and the next sync counts correctly. Every month since the period started counts at the next sync, also a month the sync missed (its allowance and top-ups). When the sync missed more than one month change, those months' allowances are added up, so an unused month's allowance can cover a later month's spend; this is accepted (in the client's favour; OpenRouter gives no usage per past month). A new key registered for a box on the ledger goes on with what the box has left this month (the store reads both keys, so `register-ai-key` then needs the OpenRouter management key typed at a hidden prompt) and keeps the box's balance; a key taken off with `unregister-ai-key` keeps the box's month as it is (on a box on the ledger this needs the OpenRouter management key typed at a hidden prompt, as for `ai-limit-sync`). Registered again for the same box, it goes on with exactly that month (this month's top-ups and allowance count once). Registered for a re-enrolled box's new id, the old box's month is settled then (this month's top-ups and spend; `register-ai-key` then needs the management key too) and what was left goes along. When the day's job stops it instead, the month is settled just before (the key's last month only: a retired key's limit is never raised again) and what was left lapses with a record. While a box's ledger key waits to be stopped, the store refuses a different key for that box (`ai_key_waiting_for_this_box`: register the waiting key again, then the new one, which then goes on as its replacement) and refuses the waiting key for a box that already has a key (`ai_key_box_has_key`): either would drop the box's month. A key replaced with `register-ai-key` (a new hash, with the management key) is stopped at once, so the box cannot spend its rest on both keys until the day's job. Once the day's job has stopped a box's ledger key, or a re-enrolled box has taken it along, that box id's month is closed: its allowance was used and what was left lapsed, so the store refuses any key for that box id until the next month (`ai_key_month_closed`); from the 1st it starts a new month (that month's allowance, no balance). An Old School top-up added for a month the box's period has already passed (`add-invoice-line --month <earlier month>`) is invoiced but does not reach the balance: add it for the current month. A box switches to the ledger when its AI page can show the balance (box task AI1c, it asks for `store/plan?ai=ledger`); until then its key keeps the monthly reset and the box is offered no top-up (Old School's own top-up still goes, for that month). `ai-keys` shows `ledger` and the balance carried in.
- **Top-ups.** A box's administrator buys one inside the box with one Yes: an amount the plan offers, at the plan's top-up rate. The store asks OpenRouter for the new limit first; only when OpenRouter took it does it write the invoice line (this month, plus VAT, in `invoice-csv`) and the record. If OpenRouter refuses, nothing is recorded and the box may try again. At most the plan's cap per box and month; above it the box tells the administrator to ask Old School. Old School's own yes is `add-invoice-line --kind ai-top-up` as before, then `ai-limit-sync` for that box (or wait for the day's sync).
- **Rate, amounts and cap.** The top-up rate is the plan's, kept per box from the day it got the plan, like the box price (CEO decision: CHF 1 buys USD 1). The amounts and the cap are the plan's as it is now, for every box on it.
- **What is stored.** The key's hash (OpenRouter's id for the key), never the key. The limit the store last set, each top-up (CHF, USD, rate, who, when, the limit after) and an audit line for each registration, limit change and top-up.

Set it up once (the CEO, from the faivr folder, the one that holds `scripts` and `web`, with the database address typed at a hidden prompt as for every store command):

1. In Vercel, Project, Settings, Environment Variables: add `OPENROUTER_MANAGEMENT_KEY` (Production), the management key from openrouter.ai, Settings, Management keys. Type it there only. Redeploy.
2. The plan's top-up amounts and cap (the CEO's answers of 30 Nov: CHF 20, 50 or 100, at most CHF 200 per box and month; CHF 1 buys USD 1), in one `define-plan` with all its other values as before:

```
node scripts/company-os-store-admin.mjs define-plan --id truchsess --name "Truchsess box" --box-chf 100 --early-bird-customers 50 --early-bird-percent 50 --early-bird-note "Early bird" --top-up-usd-per-chf 1 --top-up-choices-chf 20,50,100 --top-up-cap-chf 200 --free-months 0 --prices-exclude-vat yes --includes "Setup in our office|Updates of agents, system and AI|Safety copies|Support|2 years warranty on the box" --by "<your name>"
```

3. For each client box, after its key is made (`openrouter_appliance_keys.py create` prints "key hash ..."), register the hash and check:

```
node scripts/company-os-store-admin.mjs register-ai-key --tenant <tenant id> --instance <box id> --hash <key hash> --label "<box name>" --by "<your name>"
node scripts/company-os-store-admin.mjs ai-keys
```

4. To set one box's limit now, type the management key at a hidden prompt first, then run the sync, then forget it. Do this after `register-ai-key`, `assign-plan`, `grant-by-order` or an Old School top-up (`add-invoice-line --kind ai-top-up`) if the box should not wait for the next day's sync at 00:17 UTC. Until then `ai-keys` shows the limit as null (not set yet):

```
read -s OPENROUTER_MANAGEMENT_KEY && export OPENROUTER_MANAGEMENT_KEY
node scripts/company-os-store-admin.mjs ai-limit-sync --tenant <tenant id> --instance <box id> --by "<your name>"
unset OPENROUTER_MANAGEMENT_KEY
```

A plan defined without `--top-up-choices-chf` offers no top-ups in the box; a later `define-plan` without them keeps what the plan has.

A key deleted at OpenRouter (a leaked key): its usage can no longer be read, so the store settles it from its last stored reading (the usage at the period's start: nothing counted as used since) and records that in the audit lines. It can be replaced (`register-ai-key` with the new hash, with the management key; the new key must read with the same management key) and taken off (`unregister-ai-key`: its month is kept as stored, and `--revoke` then says `not_found_at_openrouter` and leaves the stop to the day's job). The day's job stops it from the stored reading, but only in a run where another key read or stopped fine (the store's management key and address work); otherwise it counts it as failed and tries again the next day (if no other key is left to prove it, register the key back on its box and replace it); the day's sync of a box that still has it registered fails every day until it is replaced or taken off. To move it to a re-enrolled box, replace it on the old id first, then take the new key along: a deleted key itself is refused there (404). A box given back (contract ended, or the box is no longer the client's): `unregister-ai-key --revoke`, with the management key typed at a hidden prompt, stops its key at once and records what it had left; without `--revoke` the key stays usable until the day's sync at 00:17 UTC. If it was already taken off without `--revoke`, register the same key again, then take it off with `--revoke`. A box re-enrolled in the office gets a new box id. A mark (`mark-box`, test or Old School's own) belongs to a box id: mark the new id before its key is registered, or the day's sync sets its limit like a client's. Take its key along: `unregister-ai-key` for the old id, then `register-ai-key` with the same hash for the new id (for a box on the ledger, with the management key typed at a hidden prompt for both), before the day's sync (otherwise the sync stops the key and it must be raised by hand on openrouter.ai, then registered again).

A price changed later goes the same way: `set-price --id <function> --amount-cents <cents>`. It is refused if it puts an agent above the cheapest workflow. Boxes that already hold a function keep the price they were granted at.

For customer 1 with a box and the Customers workflow, December gives:

| Line | CHF |
| --- | ---: |
| Truchsess box, monthly | 100.00 |
| Customers (USD 30 AI allowance) | 179.00 |
| Early bird: Customers 50% off | -89.50 |
| Subtotal, net | 189.50 |
| VAT 8.1% | 15.35 |
| Total | 204.85 |

With the Pricing and business models agent (CHF 59) added, the same box is CHF 248.50 net, VAT CHF 20.13, total CHF 268.63, and its AI allowance stays USD 30 (one workflow; the agent adds none). A CHF 20 top-up in January adds USD 20.

`invoice-csv` writes one row per line with the box's name; the discount is a negative amount. Subscriptions billed by Polar are not in it: Polar invoices them. `plans` shows each plan's box price, early bird, top-up rate, workflows, the paying customers so far, and whether the next one gets the early bird. `end-plan --box-plan <id> --grace-days 14 --by "<your name>"` ends a box's plan and every invoice subscription on it after the grace. The month it ends in is billed for its days. What happens to the box itself at the end of a contract is not decided yet and is not modelled.

### Cancellation and refunds

Old School's own cancellation and refund actions stay in the Polar dashboard (**Sales**, **Subscriptions** and **Orders**; refunds under **Refunds**): the FAIVR side only mirrors state and never issues a refund or revokes a subscription itself. The appliance owner cancels at the period end from the appliance (uninstall of the last package, or **Cancel subscription** on a bundle nothing is installed from) or from Polar's customer portal (**Manage subscription**); both reach the store as `subscription.canceled`.

### Production

A separate Polar organization at `https://polar.sh` (Polar reviews the account before the first payout: **Finance**, **Account** in the dashboard, up to 14 days; test purchases with real cards are not allowed there), its own organization access token and webhook endpoint (same URL path, `api_version` `2026-10`, its own secret), one product with a monthly price per function bundle (product ids differ from the sandbox: `set-price --polar-product` on each bundle), and in Vercel (Production): `POLAR_ENVIRONMENT=production`, the production `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_ORGANIZATION_ID`. Prices are the CEO's decision and are set on the Polar product, not in the store; the store's `--amount-cents` is the amount it shows the appliance and must match.

### Enrolment and Polar license keys

Enrolment stays as T6b built it: a FAIVR-issued one-time code, before any purchase. Polar's license keys are not used: tying the appliance's identity to the billing provider would defeat the interface. They could later replace the code if the CEO wants a purchase to carry the enrolment.

### Verify

From `web/`: `npm test` runs the billing-provider contract suite against both providers with recorded answers (`web/tests/company-os-billing-providers.test.ts`, fixtures under `web/tests/fixtures/polar/` and `web/tests/fixtures/stripe/api/`), the Polar store flow with webhooks signed in both of Polar's forms (the Standard Webhooks key of secrets generated on or after 8 September 2026 and the earlier Polar HMAC key; `web/tests/company-os-polar-store.test.ts`), idempotency on redelivered events, the T6b Stripe flow behind the interface, and the frozen-boundary walk extended to the billing paths. Then `npm run typecheck`, `npm run lint`, `npm run build`.
