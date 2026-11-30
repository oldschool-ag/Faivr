import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { authenticatedJson } from "@/lib/companyOs/http";
import { getPgPool } from "@/lib/postgres";
import { releaseForBox, ReleaseLookupError } from "@/lib/companyOs/truchsessReleases";

export async function GET(req: NextRequest) {
  const auth = await authenticatedJson(req);
  if (auth instanceof NextResponse) {
    const error = await auth.clone().json() as { error?: string };
    console.info("[company-os-release] box=unknown tag=none result=unauthorized");
    if (auth.status === 400 && error.error === "Missing signed identity headers")
      return NextResponse.json({ error: "Invalid Company OS signature" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    return auth;
  }
  if (req.nextUrl.searchParams.get("channel") !== "stable") {
    console.info(`[company-os-release] box=${auth.principal.instanceId} tag=none result=unsupported_channel`);
    return NextResponse.json({ error: "unsupported_release_channel" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    // UR1: the ring comes from the store's record of this signed box, never from the request
    const release = await releaseForBox(getPgPool(), { tenantId: auth.principal.tenantId, instanceId: auth.principal.instanceId }, req.nextUrl.searchParams);
    console.info(`[company-os-release] box=${auth.principal.instanceId} ring=${release.ring} tag=${release.tag}`);
    return NextResponse.json(release, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const status = error instanceof ReleaseLookupError ? error.status : 502;
    console.info(`[company-os-release] box=${auth.principal.instanceId} tag=none result=failed status=${status}`);
    const code = error instanceof ReleaseLookupError && (error.message === "release_ring_not_ready" || error.message === "release_report_invalid") ? error.message
      : status === 503 ? "release_service_unavailable" : "release_unavailable";
    return NextResponse.json({ error: code }, { status, headers: { "Cache-Control": "no-store" } });
  }
}
