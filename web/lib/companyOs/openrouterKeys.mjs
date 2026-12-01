// AI1: the store's hand on a box's OpenRouter key: read its limit and usage, set its monthly limit to the
// box's allowance. OpenRouter's management API (openrouter.ai/docs/features/provisioning-api-keys):
// GET and PATCH /api/v1/keys/{hash} with a management key as the Bearer token; ``limit`` is in USD and
// ``limit_reset: "monthly"`` resets the key's usage on the first of each month at 00:00 UTC.
//
// The management key is a store secret (OPENROUTER_MANAGEMENT_KEY, set by the CEO in Vercel); it is
// never logged, never in an error, never in an answer. A box's own key is never seen here: only its hash.
// Plain JavaScript on purpose: the admin command uses it with node and no build step.

export const OPENROUTER_API_BASE = "https://openrouter.ai/api/v1";
const KEY_HASH = /^[A-Za-z0-9_-]{8,128}$/;
const TIMEOUT_MS = 15_000;

export class OpenRouterKeyError extends Error {
  /** @param {string} code @param {number} [status] */
  constructor(code, status = 502) {
    super(code);
    this.name = "OpenRouterKeyError";
    this.code = code;
    this.status = status;
  }
}

/** @param {unknown} value */
export function keyHash(value) {
  // a key itself (sk-or-v1-..., or any sk-...) is never a hash: refused, so no key is stored or sent in a path
  if (typeof value !== "string" || !KEY_HASH.test(value) || /^sk-/i.test(value)) throw new OpenRouterKeyError("ai_key_hash_invalid", 400);
  return value;
}

/**
 * @param {{ env?: Record<string, string | undefined>; fetcher?: typeof fetch }} [options]
 */
export function openRouterKeys(options = {}) {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const base = (env.OPENROUTER_API_BASE?.trim() || OPENROUTER_API_BASE).replace(/\/+$/, "");
  const management = env.OPENROUTER_MANAGEMENT_KEY?.trim() ?? "";

  /** @param {string} method @param {string} hash @param {unknown} [body] */
  async function call(method, hash, body) {
    if (!management) throw new OpenRouterKeyError("openrouter_management_key_missing", 503);
    const path = encodeURIComponent(keyHash(hash));
    let response;
    try {
      response = await fetcher(`${base}/keys/${path}`, {
        method,
        headers: { Authorization: `Bearer ${management}`, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
      });
    } catch {
      throw new OpenRouterKeyError("openrouter_unreachable", 503);
    }
    if (!response.ok) throw new OpenRouterKeyError(`openrouter_answered_${response.status}`, response.status === 404 ? 404 : 502);
    let answer;
    try { answer = await response.json(); } catch { throw new OpenRouterKeyError("openrouter_answer_invalid", 502); }
    const data = answer && typeof answer === "object" && answer.data && typeof answer.data === "object" ? answer.data : answer;
    const limit = typeof data?.limit === "number" ? Math.round(data.limit * 100) : null;
    return {
      limitUsdCents: limit,
      // AI1 ledger (CEO, 1 Dec): the key's limit and its lifetime usage in micro-dollars (OpenRouter counts
      // below the cent); ``usage`` never resets, ``usage_monthly`` does on the 1st
      limitMicro: typeof data?.limit === "number" ? Math.round(data.limit * 1e6) : null,
      usageMicro: typeof data?.usage === "number" ? Math.round(data.usage * 1e6) : null,
      usageMonthlyMicro: typeof data?.usage_monthly === "number" ? Math.round(data.usage_monthly * 1e6) : null,
      limitReset: typeof data?.limit_reset === "string" ? data.limit_reset : null,
      usageMonthlyUsdCents: typeof data?.usage_monthly === "number" ? Math.round(data.usage_monthly * 100) : null,
      disabled: data?.disabled === true,
    };
  }

  return {
    configured: Boolean(management),
    /** @param {string} hash */
    get: (hash) => call("GET", hash),
    /** The key's limit in USD cents, reset monthly. @param {string} hash @param {number} usdCents */
    setMonthlyLimit: (hash, usdCents) => {
      if (!Number.isSafeInteger(usdCents) || usdCents < 0) throw new OpenRouterKeyError("ai_limit_invalid", 400);
      return call("PATCH", hash, { limit: usdCents / 100, limit_reset: "monthly" });
    },
    /** AI1 ledger: the key's limit in micro-dollars against its lifetime usage, never reset. @param {string} hash @param {number} micro */
    setLedgerLimit: (hash, micro) => {
      if (!Number.isSafeInteger(micro) || micro < 0) throw new OpenRouterKeyError("ai_limit_invalid", 400);
      return call("PATCH", hash, { limit: micro / 1e6, limit_reset: null });
    },
  };
}
