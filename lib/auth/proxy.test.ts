import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * Who the sign-in proxy lets through, with the Supabase client replaced by a
 * fake whose session can be set. Added with /api/monitoring (the browser's
 * error reports): it must answer without sign-in, whatever state the session
 * is in, and nothing else may change.
 */
const fake = vi.hoisted(() => ({
  userError: null as { name: string; status: number } | null,
  user: null as { id: string } | null,
  role: "admin" as string | null,
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: { getUser: async () => ({ data: { user: fake.userError ? null : fake.user }, error: fake.userError }) },
    rpc: async () => ({ data: fake.role, error: null }),
  }),
}));

let proxy: (request: NextRequest) => Promise<Response>;

beforeAll(async () => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://placeholder.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "placeholder-anon-key");
  ({ proxy } = (await import("../../proxy")) as { proxy: typeof proxy });
});
afterAll(() => vi.unstubAllEnvs());
beforeEach(() => {
  fake.userError = null;
  fake.user = null;
  fake.role = "admin";
});

function request(path: string, withSession = true): NextRequest {
  return new NextRequest(`https://musicbingo.example.invalid${path}`, {
    method: "POST",
    headers: withSession ? { cookie: "sb-placeholder-auth-token=expired" } : {},
  });
}

describe("proxy.ts and /api/monitoring", () => {
  test("lets it answer with no session cookie at all", async () => {
    const res = await proxy(request("/api/monitoring", false));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  test("lets it answer with an expired session", async () => {
    fake.userError = { name: "AuthSessionMissingError", status: 400 };
    const res = await proxy(request("/api/monitoring"));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  test("lets it answer while sign-in is down, and does not turn that into a 503", async () => {
    fake.userError = { name: "AuthRetryableFetchError", status: 0 };
    expect((await proxy(request("/api/monitoring"))).status).toBe(200);
  });
});

describe("proxy.ts is otherwise as it was", () => {
  test.each(["/admin", "/account", "/host", "/host/x", "/prep", "/brands"])("%s still sends a signed-out visitor to /login", async (path) => {
    fake.userError = { name: "AuthSessionMissingError", status: 400 };
    const res = await proxy(request(path));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe("/login");
  });

  test("a staff page still answers 503, not a redirect loop, while sign-in is down", async () => {
    fake.userError = { name: "AuthRetryableFetchError", status: 0 };
    expect((await proxy(request("/host"))).status).toBe(503);
  });

  test("a signed-in host still reaches /host but not /admin", async () => {
    fake.user = { id: "u1" };
    fake.role = "host";
    expect((await proxy(request("/host"))).status).toBe(200);
    const res = await proxy(request("/admin"));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe("/host");
  });

  test.each(["/tv", "/display/x", "/guest/x", "/api/tv/pairing", "/api/errors"])("%s is still open to the proxy", async (path) => {
    fake.userError = { name: "AuthSessionMissingError", status: 400 };
    const res = await proxy(request(path));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });
});
