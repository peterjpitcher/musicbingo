import { NextRequest, NextResponse } from "next/server";

import { requireStaff } from "@/lib/auth/routeGuard";
import { readHostDeviceHeader } from "@/lib/live/hostDevice";
import { missingDeviceResponse } from "@/lib/live/liveWriteResponse";
import { validateRemoteIntent } from "@/lib/live/remoteActions";
import { claimLiveIntents } from "@/lib/live/sessionRepo";
import { reportError } from "@/lib/reportError";

/**
 * The console in control claims the phone remote's waiting requests, about
 * once a second. Claiming marks them applied, so each runs once. Any request
 * whose arguments no longer check out is dropped here.
 */
export const runtime = "nodejs";

type RouteParams = { params: Promise<{ id: string }> };

function json(status: number, body: unknown): Response {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest, { params }: RouteParams): Promise<Response> {
  try {
    const { id } = await params;
    const gate = await requireStaff(request);
    if (!gate.ok) return gate.response;
    const deviceId = readHostDeviceHeader(request.headers);
    if (!deviceId) return missingDeviceResponse();

    const result = await claimLiveIntents({ sessionId: id, deviceId, userId: gate.userId });
    if (!result.ok) {
      if (result.reason === "missing") return json(404, { ok: false, reason: "missing" });
      if (result.reason === "inactive") return json(403, { ok: false, reason: "inactive" });
      return json(409, { ok: false, reason: "not_controller" });
    }
    const intents = result.intents.flatMap((row) => {
      const valid = validateRemoteIntent(row.action, row.args);
      return valid ? [{ id: row.id, action: valid.action, args: valid.args }] : [];
    });
    return json(200, { ok: true, intents });
  } catch (err) {
    await reportError({ scope: "api:session-intents:claim" }, err);
    return json(500, { ok: false, error: "Could not read the remote's requests." });
  }
}
