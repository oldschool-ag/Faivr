#!/usr/bin/env node
// Old School's publisher-side administration of the private Truchsess store (T6b).
//
//   DATABASE_URL=... node scripts/company-os-store-admin.mjs <command> [options]
//
//   enrol-publisher   --public-key <ed25519-....pub> --publisher-id old-school --name "Old School AG"
//                     registers (or refreshes) the publisher key; the key id is derived from the key
//   create-bundle     --id design-review --name "Design review" --description "..." --amount-cents 4900 [--currency chf] [--polar-product <uuid>] [--stripe-price price_...]
//                     [--kind workflow|agent [--ai-allowance-usd 30] --by <admin>]   (ST1: see set-bundle-kind; a new bundle is a workflow until told)
//                     one Polar product (one monthly recurring price) per function bundle; the Stripe price is the second
//                     provider's reference. Without the active provider's reference the bundle is listed but cannot be subscribed
//   set-price         --id design-review [--polar-product <uuid>] [--stripe-price price_...] [--amount-cents 4900]
//                     at least one of them; --amount-cents alone changes the list price (what invoices use), not Polar's price
//   add-package       --bundle design-review --model-id faivr.agent.<slug>
//   remove-package    --bundle design-review --package faivr.agent.<slug>
//   issue-code        --label "Bernd's appliance" [--tenant <uuid>] [--days 14] [--by bernd@example] [--owner-email bernd@example]
//                     prints the one-time enrolment code ONCE; only its hash is stored. The owner email, if given, pre-fills the
//                     billing provider's checkout for that tenant (one provider customer per owner)
//   list              bundles, packages, appliances, subscriptions
//
//   ST1, subscriptions by order (billed by invoice; no billing provider is asked, ever):
//   grant-by-order    --tenant <uuid> --instance <uuid> --bundle design-review --start 2026-11-30 [--end 2027-11-30] [--copy 1] --by <admin> [--note "..."]
//                     the box gets an active subscription to the function; it installs exactly as after a paid checkout.
//                     The start is the day invoice billing starts (may lie ahead: the box can install at once, e.g. the
//                     office is prepared before the contract starts); the end date, if given, ends it on that day
//   end-subscription  --subscription <uuid> --grace-days 14 --by <admin> [--reason "..."] [--provider-not-told]
//                     ends a subscription after the grace: what is installed keeps working until then, nothing new is installed;
//                     afterwards the box stops the function. For an invoice subscription that is all. A Polar (sandbox)
//                     subscription needs --provider-not-told: the store ends it, Polar is not asked, Polar events no longer change it
//   sell-by-order     --id design-review --by-order yes|no
//                     yes: the box cannot buy the function itself (the catalog says buyable:false, purchase:"order")
//   orders            the subscriptions by order and the ones an administrator ended, with their audit lines
//
//   ST1 plans: what Old School invoices per box (every value is data; nothing is priced in code). Per box and month,
//   plus VAT: the box (none on own hardware), each workflow (with its USD AI allowance), each single agent, and for
//   early-bird customers a discount on the first workflow. Never per person.
//   set-bundle-kind   --id <bundle> --kind workflow|agent [--ai-allowance-usd 30] --by <admin>
//                     a workflow includes a USD AI allowance; a single agent has none. An agent's price never exceeds
//                     a workflow's (checked after every price or kind change; create-bundle and set-price are checked too)
//   define-plan       --id truchsess --name "Truchsess box" --box-chf 100 --early-bird-customers 50 --early-bird-percent 50
//                     --early-bird-note "Early bird" --top-up-usd-per-chf 1 --free-months 0 --prices-exclude-vat yes
//                     --includes "Setup in our office|..." [--currency chf] --by <admin>
//                     [--top-up-choices-chf 20,50,100] [--top-up-cap-chf 200]
//                     defines or changes a plan; boxes that already hold the plan keep the terms they got (the box
//                     price, early bird and top-up rate). The top-up choices and cap (AI1) are what a box's administrator
//                     may buy inside the box each month without Old School's yes; they apply to every box on the plan
//                     at once. Left out, a plan keeps what it has (a new plan offers none until they are set)
//   plan-function     --plan <plan> --bundle <workflow or agent> --granted yes|no --by <admin>
//                     granted with the plan, by order, at its list price (the catalog entry's monthly price)
//   mark-box          --tenant <uuid> --instance <uuid> --as test|old-school|client --by <admin> [--note "box 1"]
//                     a test box or Old School's own box never counts as a customer and is never invoiced; client removes the mark.
//                     Mark a box before it gets a plan (its customer number is set then)
//   set-vat-rate      --from 2024-01-01 --percent 8.1 --by <admin>
//                     the Swiss VAT rate from that day; an invoice month uses the rate in force on its first day
//   assign-plan       --tenant <uuid> --instance <uuid> --plan <plan> --start 2026-12-01 [--end ...] [--own-hardware] --by <admin> [--note "..."]
//                     gives the box the plan (the next customer number, the early bird for the first ones, kept) and grants its
//                     workflows by order; --own-hardware: the customer runs on its own device or server, no box line
//   end-plan          --box-plan <uuid> --grace-days 14 --by <admin> [--reason "..."]
//                     ends the box's plan and every invoice subscription on it after the grace
//   add-invoice-line  --tenant <uuid> --instance <uuid> --month 2027-01 --kind ai-top-up|ai-use-above-allowance --amount-chf 20 --by <admin> [--description "..."]
//   invoice-csv       --month 2027-01 [--tenant <uuid> --instance <uuid>] [--include-not-invoiced]
//                     per box what to invoice for the month (plan, workflows, add-ons, one-time lines, net, VAT, total), as CSV
//   plans             the plans, their workflows, price steps, paying customers so far and what the next one pays
//
//   AI1 AI allowance: a client box's OpenRouter key has a limit in USD (its workflows' allowances plus the month's
//   top-ups), which the store sets. Only the key's hash is ever registered, never the key.
//   register-ai-key   --tenant <uuid> --instance <uuid> --hash <the key's hash from OpenRouter> --by <admin> [--label "box 3"]
//                     registering a new key for a box takes the old one off and sets it to 0 at once: type the
//                     OpenRouter management key at a hidden prompt first (not needed for a marked box);
//                     for a box on the AI ledger the new key goes on with what the box has left this month, which
//                     needs the OpenRouter management key typed at a hidden prompt
//   unregister-ai-key --tenant <uuid> --instance <uuid> --by <admin> [--revoke]
//                     a box on the AI ledger is settled first: type the OpenRouter management key at a hidden prompt
//                     a re-enrolled box: the key is stopped (limit 0) by the day's sync, unless it is registered
//                     again first (for the re-enrolled box's new id); a box given back: --revoke stops the key at
//                     once and records what it had left (needs the management key)
//   ai-keys           the registered keys: box, label, the limit the store last set and when (no key, no hash);
//                     limit null: not set yet (the day's sync, or ai-limit-sync, sets it)
//   ai-limit-sync     --tenant <uuid> --instance <uuid> --by <admin>
//                     sets that box's key limit now (after an Old School top-up with add-invoice-line, for example); needs
//                     OPENROUTER_MANAGEMENT_KEY typed at a hidden prompt. The store does this for every box once a day anyway
//
// Nothing here touches Polar or Stripe: the CEO creates the product (Polar, sandbox first) or the price (Stripe) in the provider's dashboard
// and pastes its id. Nothing here touches the chain.
import { createHash, createPublicKey, randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "../web/node_modules/pg/lib/index.js";
import { assertFunctionLeadAvailable, latestVersionIsFunctionLead } from "./company-os-function-leads.mjs";
import { endSubscriptionByAdmin, grantSubscriptionByOrder, orderSubscriptions } from "../web/lib/companyOs/subscriptionOrders.mjs";
import { aiKeys, registerAiKey, syncAiLimit, unregisterAiKey } from "../web/lib/companyOs/aiAllowance.mjs";
import { openRouterKeys } from "../web/lib/companyOs/openrouterKeys.mjs";
import { addInvoiceLine, assertCatalogPrices, assignPlan, definePlan, endPlan, invoiceCsv, invoiceLines, markBox, planList, setBundleKind, setPlanFunction, setVatRate } from "../web/lib/companyOs/boxPlans.mjs";

const [command, ...rest] = process.argv.slice(2);
const options = {};
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i].startsWith("--")) {
    const key = rest[i].slice(2);
    const value = rest[i + 1] !== undefined && !rest[i + 1].startsWith("--") ? rest[++i] : "true";
    options[key] = value;
  }
}
const need = (name) => {
  if (!options[name]) {
    console.error(`--${name} is required`);
    process.exit(2);
  }
  return options[name];
};
const bundleIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const modelIdPattern = /^faivr\.agent\.[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

function keyIdFor(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`publisher key must be Ed25519, got ${key.asymmetricKeyType}`);
  const der = key.export({ type: "spki", format: "der" });
  return { keyId: `ed25519-${createHash("sha256").update(der.subarray(der.length - 32)).digest("hex").slice(0, 16)}`, pem: key.export({ type: "spki", format: "pem" }).toString() };
}

function enrolmentCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const groups = [];
  for (let g = 0; g < 4; g += 1) {
    let group = "";
    for (let i = 0; i < 5; i += 1) group += alphabet[randomInt(alphabet.length)];
    groups.push(group);
  }
  return `TRS-${groups.join("-")}`;
}

if (!command || !process.env.DATABASE_URL) {
  console.error("Usage: DATABASE_URL=... node scripts/company-os-store-admin.mjs enrol-publisher|create-bundle|set-price|add-package|remove-package|issue-code|list|grant-by-order|end-subscription|sell-by-order|orders|set-bundle-kind|define-plan|plan-function|mark-box|set-vat-rate|assign-plan|end-plan|add-invoice-line|invoice-csv|plans|register-ai-key|unregister-ai-key|ai-keys|ai-limit-sync [options]");
  process.exit(2);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
// round 9 review: a command's answer is printed only once its COMMIT went through
const printed = [];
const print = (line) => printed.push(line);
await client.connect();
try {
  await client.query("BEGIN");
  if (command === "enrol-publisher") {
    const pem = await readFile(need("public-key"), "utf8");
    if (pem.includes("PRIVATE KEY")) throw new Error("that is a private key; register the .pub file");
    const { keyId, pem: normalized } = keyIdFor(pem);
    await client.query(
      "INSERT INTO company_os_publishers(key_id,public_key,status,publisher_id,name) VALUES($1,$2,'active',$3,$4) ON CONFLICT(key_id) DO UPDATE SET public_key=EXCLUDED.public_key,status='active',publisher_id=EXCLUDED.publisher_id,name=EXCLUDED.name",
      [keyId, normalized, need("publisher-id"), need("name")],
    );
    print(JSON.stringify({ publisherEnrolled: true, keyId, publisherId: options["publisher-id"], name: options.name }));
  } else if (command === "create-bundle" || command === "set-price") {
    const id = need("id");
    if (!bundleIdPattern.test(id)) throw new Error("bundle id must be lower-case words joined by hyphens");
    const price = options["stripe-price"] ?? null;
    if (price !== null && !/^price_[A-Za-z0-9]+$/.test(price)) throw new Error("the Stripe price id has the form price_...");
    const product = options["polar-product"] ?? null;
    if (product !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(product)) throw new Error("the Polar product id is the UUID shown by 'Copy Product ID' in the Polar dashboard");
    if (command === "create-bundle") {
      const amount = Number.parseInt(need("amount-cents"), 10);
      if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("--amount-cents must be a whole number of minor units");
      await client.query(
        "INSERT INTO company_os_function_bundles(id,name,description,stripe_price_id,polar_product_id,monthly_price_cents,currency) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,stripe_price_id=COALESCE(EXCLUDED.stripe_price_id,company_os_function_bundles.stripe_price_id),polar_product_id=COALESCE(EXCLUDED.polar_product_id,company_os_function_bundles.polar_product_id),monthly_price_cents=EXCLUDED.monthly_price_cents,currency=EXCLUDED.currency,updated_at=now()",
        [id, need("name"), need("description"), price, product, amount, (options.currency ?? "chf").toLowerCase()],
      );
      // ST1: the kind in the same transaction, so a new agent is never checked as a workflow first
      if (options.kind !== undefined) await setBundleKind(client, { bundleId: id, kind: options.kind, aiAllowanceUsd: options["ai-allowance-usd"] ?? null, administrator: need("by") });
    } else {
      const amount = options["amount-cents"] !== undefined ? Number.parseInt(options["amount-cents"], 10) : null;
      if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0)) throw new Error("--amount-cents must be a whole number of minor units");
      // ST1: a list price alone may change (the price invoices use); a Polar product's own price is changed in Polar
      if (price === null && product === null && amount === null) throw new Error("--amount-cents, --polar-product or --stripe-price is required");
      const updated = await client.query(
        "UPDATE company_os_function_bundles SET stripe_price_id=COALESCE($2,stripe_price_id),polar_product_id=COALESCE($3,polar_product_id),monthly_price_cents=COALESCE($4,monthly_price_cents),updated_at=now() WHERE id=$1 RETURNING id",
        [id, price, product, amount],
      );
      if (!updated.rowCount) throw new Error(`bundle ${id} does not exist`);
    }
    const row = (await client.query("SELECT id,name,polar_product_id,stripe_price_id,monthly_price_cents,currency FROM company_os_function_bundles WHERE id=$1", [id])).rows[0];
    // subscribable under the active provider (FAIVR_BILLING_PROVIDER, polar by default); the value itself is not echoed
    // ST1: an agent's price never exceeds a workflow's
    await assertCatalogPrices(client);
    const usesStripe = (process.env.FAIVR_BILLING_PROVIDER ?? "polar").trim().toLowerCase() === "stripe";
    print(JSON.stringify({ bundle: row, subscribable: Boolean(usesStripe ? row.stripe_price_id : row.polar_product_id) }));
  } else if (command === "add-package") {
    const bundle = need("bundle"), modelId = need("model-id");
    if (!modelIdPattern.test(modelId)) throw new Error("model id must be faivr.agent.<slug>");
    const exists = await client.query("SELECT 1 FROM company_os_packages WHERE id=$1", [modelId]);
    if (!exists.rowCount) throw new Error(`package ${modelId} is not imported yet; run scripts/import-company-os-bundle.mjs first`);
    const bundleRow = await client.query("SELECT 1 FROM company_os_function_bundles WHERE id=$1", [bundle]);
    if (!bundleRow.rowCount) throw new Error(`bundle ${bundle} does not exist`);
    const versions = await client.query("SELECT version,manifest FROM company_os_package_versions WHERE package_id=$1 AND status='published'", [modelId]);
    if (latestVersionIsFunctionLead(versions.rows)) await assertFunctionLeadAvailable(client, bundle, modelId);
    await client.query("INSERT INTO company_os_bundle_packages(bundle_id,package_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [bundle, modelId]);
    print(JSON.stringify({ bundle, modelId, added: true }));
  } else if (command === "remove-package") {
    const bundle = need("bundle"), packageId = need("package");
    if (!modelIdPattern.test(packageId)) throw new Error("package must be faivr.agent.<slug>");
    const bundleRow = await client.query("SELECT id,public_listing FROM company_os_function_bundles WHERE id=$1", [bundle]);
    if (!bundleRow.rowCount) throw new Error(`bundle ${bundle} does not exist`);
    const member = await client.query("SELECT 1 FROM company_os_bundle_packages WHERE bundle_id=$1 AND package_id=$2", [bundle, packageId]);
    if (!member.rowCount) throw new Error(`package ${packageId} is not in bundle ${bundle}`);
    const count = await client.query("SELECT count(*)::int AS members FROM company_os_bundle_packages WHERE bundle_id=$1", [bundle]);
    if (bundleRow.rows[0].public_listing && Number(count.rows[0].members) <= 1) throw new Error("cannot empty a public bundle");
    await client.query("DELETE FROM company_os_bundle_packages WHERE bundle_id=$1 AND package_id=$2", [bundle, packageId]);
    await client.query("UPDATE company_os_packages SET public_listing=false WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM company_os_bundle_packages bp JOIN company_os_function_bundles b ON b.id=bp.bundle_id WHERE bp.package_id=$1 AND b.public_listing=true)", [packageId]);
    print(JSON.stringify({ bundle, packageId, removed: true }));
  } else if (command === "issue-code") {
    const label = need("label");
    const tenantId = options.tenant ?? randomUUID();
    const days = Number.parseInt(options.days ?? "14", 10);
    const code = enrolmentCode();
    const ownerEmail = options["owner-email"] ?? null;
    if (ownerEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) throw new Error("--owner-email must be an email address");
    await client.query(
      "INSERT INTO company_os_enrolment_codes(code_hash,tenant_id,label,created_by,expires_at,owner_email) VALUES($1,$2,$3,$4,now()+($5::text||' days')::interval,$6)",
      [createHash("sha256").update(code).digest("hex"), tenantId, label, options.by ?? process.env.USER ?? "store-admin", String(days), ownerEmail],
    );
    print(JSON.stringify({ enrolmentCode: code, tenantId, label, expiresInDays: days, ownerEmail, note: "shown once; only the hash is stored" }));
  } else if (command === "list") {
    const bundles = (await client.query("SELECT b.id,b.name,b.polar_product_id,b.stripe_price_id,b.monthly_price_cents,b.currency,b.status,b.sold_by_order,(SELECT array_agg(package_id ORDER BY package_id) FROM company_os_bundle_packages WHERE bundle_id=b.id) AS packages FROM company_os_function_bundles b ORDER BY b.id")).rows;
    const packages = (await client.query("SELECT p.id,p.name,v.version,v.artifact_sha256,v.publisher_key_id,(SELECT count(*) FROM company_os_package_artifacts a WHERE a.version_id=v.id)::int AS inline_artifacts FROM company_os_packages p JOIN company_os_package_versions v ON v.package_id=p.id AND v.status='published' ORDER BY p.id,v.published_at DESC")).rows;
    const appliances = (await client.query("SELECT tenant_id,instance_id,key_id,label,enrolled_at,last_contact_at,revoked_at FROM company_os_instance_keys ORDER BY enrolled_at NULLS LAST")).rows;
    const subscriptions = (await client.query("SELECT id,tenant_id,instance_id,bundle_id,copy_number,subscription_state,billing_provider,provider_subscription_id,created_at,cancel_effective_at,billing_ends_at,granted_by,admin_ended_by FROM company_os_bundle_subscriptions ORDER BY created_at DESC LIMIT 50")).rows;
    const codes = (await client.query("SELECT label,tenant_id,created_at,expires_at,used_at,instance_id FROM company_os_enrolment_codes ORDER BY created_at DESC LIMIT 50")).rows;
    print(JSON.stringify({ bundles, packages, appliances, subscriptions, enrolmentCodes: codes }, null, 2));
  } else if (command === "grant-by-order") {
    const copy = options.copy !== undefined ? Number.parseInt(options.copy, 10) : 1;
    const granted = await grantSubscriptionByOrder(client, { tenantId: need("tenant"), instanceId: need("instance"), bundleId: need("bundle"), copyNumber: copy, startsOn: need("start"), endsOn: options.end ?? null, administrator: need("by"), note: options.note ?? null });
    print(JSON.stringify({ granted }));
  } else if (command === "end-subscription") {
    const graceDays = Number.parseInt(need("grace-days"), 10);
    const ended = await endSubscriptionByAdmin(client, { subscriptionId: need("subscription"), graceDays, administrator: need("by"), reason: options.reason ?? null, confirmProviderNotTold: options["provider-not-told"] === "true" });
    print(JSON.stringify({ ended }));
  } else if (command === "sell-by-order") {
    const id = need("id");
    const value = need("by-order");
    if (!["yes", "no"].includes(value)) throw new Error("--by-order is yes or no");
    const updated = await client.query("UPDATE company_os_function_bundles SET sold_by_order=$2,updated_at=now() WHERE id=$1 RETURNING id,sold_by_order", [id, value === "yes"]);
    if (!updated.rowCount) throw new Error(`bundle ${id} does not exist`);
    print(JSON.stringify({ bundle: updated.rows[0] }));
  } else if (command === "orders") {
    const subscriptions = await orderSubscriptions(client);
    const audit = (await client.query("SELECT subscription_id,action,administrator,detail,created_at FROM company_os_subscription_audit ORDER BY created_at DESC LIMIT 200")).rows;
    print(JSON.stringify({ subscriptions, audit }, null, 2));
  } else if (command === "define-plan") {
    const yesNo = (name) => {
      const value = need(name);
      if (!["yes", "no"].includes(value)) throw new Error(`--${name} is yes or no`);
      return value === "yes";
    };
    const plan = await definePlan(client, {
      id: need("id"), name: need("name"), boxChf: need("box-chf"), currency: options.currency ?? "chf", pricesExcludeVat: yesNo("prices-exclude-vat"),
      earlyBirdCustomers: Number.parseInt(need("early-bird-customers"), 10), earlyBirdPercent: need("early-bird-percent"), earlyBirdNote: options["early-bird-note"] ?? null,
      topUpUsdPerChf: need("top-up-usd-per-chf"), topUpChoicesChf: options["top-up-choices-chf"] ?? null, topUpCapChf: options["top-up-cap-chf"] ?? null, freeMonths: Number.parseInt(need("free-months"), 10), includes: need("includes").split("|"), administrator: need("by"),
    });
    print(JSON.stringify({ plan }));
  } else if (command === "plan-function") {
    const value = need("granted");
    if (!["yes", "no"].includes(value)) throw new Error("--granted is yes or no");
    print(JSON.stringify({ planFunction: await setPlanFunction(client, { planId: need("plan"), bundleId: need("bundle"), granted: value === "yes", administrator: need("by") }) }));
  } else if (command === "set-bundle-kind") {
    print(JSON.stringify({ bundle: await setBundleKind(client, { bundleId: need("id"), kind: need("kind"), aiAllowanceUsd: options["ai-allowance-usd"] ?? null, administrator: need("by") }) }));
  } else if (command === "mark-box") {
    print(JSON.stringify({ box: await markBox(client, { tenantId: need("tenant"), instanceId: need("instance"), as: need("as"), note: options.note ?? null, administrator: need("by") }) }));
  } else if (command === "set-vat-rate") {
    print(JSON.stringify({ vat: await setVatRate(client, { from: need("from"), percent: need("percent"), administrator: need("by") }) }));
  } else if (command === "assign-plan") {
    print(JSON.stringify({ assigned: await assignPlan(client, { tenantId: need("tenant"), instanceId: need("instance"), planId: need("plan"), startsOn: need("start"), endsOn: options.end ?? null, ownHardware: options["own-hardware"] === "true", administrator: need("by"), note: options.note ?? null }) }));
  } else if (command === "end-plan") {
    print(JSON.stringify({ ended: await endPlan(client, { boxPlanId: need("box-plan"), graceDays: Number.parseInt(need("grace-days"), 10), administrator: need("by"), reason: options.reason ?? null }) }));
  } else if (command === "add-invoice-line") {
    print(JSON.stringify({ invoiceLine: await addInvoiceLine(client, { tenantId: need("tenant"), instanceId: need("instance"), month: need("month"), kind: need("kind"), amountChf: need("amount-chf"), description: options.description ?? null, administrator: need("by") }) }));
  } else if (command === "invoice-csv") {
    process.stdout.write(invoiceCsv(await invoiceLines(client, { month: need("month"), tenantId: options.tenant ?? null, instanceId: options.instance ?? null }), { includeNotInvoiced: options["include-not-invoiced"] === "true" }));
  } else if (command === "plans") {
    print(JSON.stringify({ plans: await planList(client) }, null, 2));
  } else if (command === "register-ai-key") {
    // a new key for a box on the AI ledger reads both keys: that needs the management key
    const openrouter = openRouterKeys();
    print(JSON.stringify({ aiKey: await registerAiKey(client, { tenantId: need("tenant"), instanceId: need("instance"), keyHash: need("hash"), label: options.label ?? null, administrator: need("by"), openrouter: openrouter.configured ? openrouter : undefined }) }));
  } else if (command === "unregister-ai-key") {
    // a box on the ledger is settled first (this month's top-ups and spend): that needs the management key
    const openrouter = openRouterKeys();
    print(JSON.stringify({ aiKey: await unregisterAiKey(client, { tenantId: need("tenant"), instanceId: need("instance"), administrator: need("by"), openrouter: openrouter.configured ? openrouter : undefined, revoke: options.revoke === "true" }) }));
  } else if (command === "ai-keys") {
    print(JSON.stringify({ aiKeys: await aiKeys(client) }, null, 2));
  } else if (command === "ai-limit-sync") {
    const openrouter = openRouterKeys();
    if (!openrouter.configured) throw new Error("type the OpenRouter management key at a hidden prompt first (see the runbook)");
    print(JSON.stringify({ aiLimit: await syncAiLimit(client, { tenantId: need("tenant"), instanceId: need("instance"), actor: need("by"), openrouter }) }));
  } else {
    throw new Error(`unknown command ${command}`);
  }
  await client.query("COMMIT");
  for (const line of printed) console.log(line);
} catch (error) {
  await client.query("ROLLBACK");
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end();
}
