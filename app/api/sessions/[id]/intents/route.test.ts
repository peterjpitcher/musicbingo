import { NextRequest } from "next/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

/** The phone remote's queue routes: the gate is proved in lib/auth/routeRegistry.test.ts, the database functions in the migration. */

const queueLiveIntent = vi.fn();
const claimLiveIntents = vi.fn();
const reportError = vi.fn(async () => undefined);
const requireStaff = vi.fn();

vi.mock("@/lib/auth/routeGuard", () => ({ requireStaff }));
vi.mock("@/lib/live/sessionRepo", () => ({ queueLiveIntent, claimLiveIntents }));
vi.mock("@/lib/reportError", () => ({ reportError }));

const queue = await import("./route");
const claim = await import("./claim/route");

const DEVICE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ctx = { params: Promise.resolve({ id: "game-1" }) };

function request(path: string, body?: unknown, device: string | null = DEVICE): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (device) headers["x-host-device"] = device;
  return new NextRequest(`http://127.0.0.1/api/sessions/game-1/${path}`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  queueLiveIntent.mockReset();
  claimLiveIntents.mockReset();
  reportError.mockClear();
  requireStaff.mockReset();
  requireStaff.mockResolvedValue({ ok: true, via: "staff", userId: "user-1", role: "host" });
});

describe("POST /api/sessions/[id]/intents", () => {
  test("queues an allowed action with cleaned arguments and answers 202", async () => {
    queueLiveIntent.mockResolvedValue({ ok: true, id: 7 });
    const res = await queue.POST(request("intents", { action: "step_screen", args: { delta: 1, evil: "x" } }), ctx);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, id: 7 });
    expect(queueLiveIntent).toHaveBeenCalledWith({
      sessionId: "game-1",
      deviceId: DEVICE,
      userId: "user-1",
      action: "step_screen",
      args: { delta: 1 },
    });
  });

  test("refuses an action off the allow-list and bad arguments without queueing", async () => {
    expect((await queue.POST(request("intents", { action: "save_timing", args: {} }), ctx)).status).toBe(400);
    expect((await queue.POST(request("intents", { action: "award", args: { teamId: "t", points: -1, label: "x" } }), ctx)).status).toBe(400);
    expect((await queue.POST(request("intents"), ctx)).status).toBe(400);
    expect(queueLiveIntent).not.toHaveBeenCalled();
  });

  test("needs the console's device id", async () => {
    const res = await queue.POST(request("intents", { action: "claim" }, null), ctx);
    expect(res.status).toBe(400);
    expect(queueLiveIntent).not.toHaveBeenCalled();
  });

  test("passes the gate's refusal through", async () => {
    requireStaff.mockResolvedValue({ ok: false, response: new Response("{}", { status: 401 }) });
    expect((await queue.POST(request("intents", { action: "claim" }), ctx)).status).toBe(401);
    expect(queueLiveIntent).not.toHaveBeenCalled();
  });

  test.each([
    ["missing", 404],
    ["inactive", 403],
    ["busy", 429],
  ])("the database saying %s answers %i", async (reason, status) => {
    queueLiveIntent.mockResolvedValue({ ok: false, reason });
    const res = await queue.POST(request("intents", { action: "claim" }), ctx);
    expect(res.status).toBe(status);
    expect((await res.json()).ok).toBe(false);
  });

  test("a database failure answers 500 and is reported", async () => {
    queueLiveIntent.mockRejectedValue(new Error("down"));
    const res = await queue.POST(request("intents", { action: "claim" }), ctx);
    expect(res.status).toBe(500);
    expect((await res.json()).ok).toBe(false);
    expect(reportError).toHaveBeenCalledOnce();
  });
});

describe("POST /api/sessions/[id]/intents/claim", () => {
  test("hands back the queue, dropping any request that no longer checks out", async () => {
    claimLiveIntents.mockResolvedValue({
      ok: true,
      intents: [
        { id: 1, action: "step_screen", args: { delta: 1, extra: 1 }, deviceId: DEVICE },
        { id: 2, action: "save_timing", args: {}, deviceId: DEVICE },
        { id: 3, action: "award", args: { teamId: "t", points: 1e9, label: "x" }, deviceId: DEVICE },
        { id: 4, action: "claim", args: {}, deviceId: DEVICE },
      ],
    });
    const res = await claim.POST(request("intents/claim"), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      intents: [
        { id: 1, action: "step_screen", args: { delta: 1 } },
        { id: 4, action: "claim", args: {} },
      ],
    });
    expect(claimLiveIntents).toHaveBeenCalledWith({ sessionId: "game-1", deviceId: DEVICE, userId: "user-1" });
  });

  test.each([
    ["not_controller", 409],
    ["missing", 404],
    ["inactive", 403],
  ])("%s answers %i", async (reason, status) => {
    claimLiveIntents.mockResolvedValue({ ok: false, reason });
    const res = await claim.POST(request("intents/claim"), ctx);
    expect(res.status).toBe(status);
    expect((await res.json()).reason).toBe(reason);
  });

  test("needs the device id and the gate", async () => {
    expect((await claim.POST(request("intents/claim", undefined, null), ctx)).status).toBe(400);
    requireStaff.mockResolvedValue({ ok: false, response: new Response("{}", { status: 403 }) });
    expect((await claim.POST(request("intents/claim"), ctx)).status).toBe(403);
    expect(claimLiveIntents).not.toHaveBeenCalled();
  });

  test("a database failure answers 500 and is reported", async () => {
    claimLiveIntents.mockRejectedValue(new Error("down"));
    const res = await claim.POST(request("intents/claim"), ctx);
    expect(res.status).toBe(500);
    expect(reportError).toHaveBeenCalledOnce();
  });
});
