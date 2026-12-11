import { NextRequest, NextResponse } from "next/server";

import { requireStaff } from "@/lib/auth/routeGuard";
import { readHostDeviceHeader } from "@/lib/live/hostDevice";
import { missingDeviceResponse } from "@/lib/live/liveWriteResponse";
import { validateRemoteIntent } from "@/lib/live/remoteActions";
import { queueLiveIntent } from "@/lib/live/sessionRepo";
import { reportError } from "@/lib/reportError";

/**
 * The phone remote queues a show button here (migration 20261211170000); the
 * console in control claims it at /intents/claim and runs it. Only an action
 * on the allow-list in lib/live/remoteActions.ts, with checked arguments, is
 * ever queued.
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

    const body = (await request.json().catch(() => null)) as { action?: unknown; args?: unknown } | null;
    const intent = validateRemoteIntent(body?.action, body?.args);
    if (!intent) return json(400, { ok: false, reason: "invalid", error: "That request is not one the remote can send." });

    const result = await queueLiveIntent({ sessionId: id, deviceId, userId: gate.userId, action: intent.action, args: intent.args });
    if (result.ok) return json(202, { ok: true, id: result.id });
    if (result.reason === "missing") return json(404, { ok: false, reason: "missing", error: "This game no longer exists." });
    if (result.reason === "inactive") return json(403, { ok: false, reason: "inactive", error: "This account can no longer run the game." });
    return json(429, { ok: false, reason: "busy", error: "The laptop is not keeping up. Try again in a moment." });
  } catch (err) {
    await reportError({ scope: "api:session-intents:queue" }, err);
    return json(500, { ok: false, error: "Could not send that to the laptop." });
  }
}
