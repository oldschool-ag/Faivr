import { NextRequest, NextResponse } from "next/server";
import { syncAllAiLimits } from "@/lib/companyOs/aiAllowance.mjs";
import { openRouterKeys } from "@/lib/companyOs/openrouterKeys.mjs";
import { getPgPool } from "@/lib/postgres";

function authorized(request: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  return Boolean(secret) && request.headers.get("authorization") === `Bearer ${secret}`;
}

/**
 * AI1: twice a day (00:17 and 23:47 UTC), every registered box key's limit is set to the box's allowance
 * this month (the new month's allowance on the 1st, a repair after a failed or hand-made change); the
 * evening run on a month's last day stops the key of a contract that ends with the month. Counts only: no
 * box, key or amount in the answer.
 */
export async function GET(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const openrouter = openRouterKeys();
  if (!openrouter.configured) return NextResponse.json({ error: "openrouter_management_key_missing" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  const counts = await syncAllAiLimits(getPgPool(), { openrouter });
  return NextResponse.json(counts, { headers: { "Cache-Control": "no-store" } });
}
