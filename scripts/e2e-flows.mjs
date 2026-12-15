#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import JSZip from "jszip";
import { PDFDocument } from "pdf-lib";
import { chromium, webkit } from "playwright";

const HOST = "127.0.0.1";
const PORT = 3100;
const BASE_URL = `http://${HOST}:${PORT}`;
const OUTPUT_DIR = resolve(process.cwd(), "output", "playwright");
const DOWNLOAD_PATH = resolve(OUTPUT_DIR, "music-bingo-event-pack.zip");

// Staff sign-in (M-8). The dev server talks to a stand-in for Supabase Auth
// (startMockSupabase below), so the flows sign in through the real /login
// page, the real server action and the real proxy, with no credentials.
const MOCK_SUPABASE_PORT = 54399;
const MOCK_SUPABASE_URL = `http://${HOST}:${MOCK_SUPABASE_PORT}`;
const STAFF_EMAIL = "host@e2e.test";
const STAFF_PASSWORD = "e2e-only-password-not-real";
const STAFF_USER_ID = "00000000-0000-4000-8000-0000000000e2";
const TURNSTILE_TEST_TOKEN = "e2e-turnstile-token";

/** Placeholder settings for the dev server: none is a real secret. */
const AUTH_TEST_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: MOCK_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "e2e-anon-key-placeholder-only",
  SUPABASE_URL: MOCK_SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: "e2e-service-role-key-placeholder-only",
  NEXT_PUBLIC_APP_URL: BASE_URL,
  // Cloudflare's published always-pass test keys.
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
  TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
  AUDIT_HMAC_KEY: "v1:e2e-placeholder-not-a-secret-0123456789abcdef",
  LIVE_LINK_SECRET: "e2e-live-link-secret-placeholder",
};

function base64url(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** A JWT-shaped access token (the mock never checks a signature). */
function makeAccessToken(serial) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub: STAFF_USER_ID, email: STAFF_EMAIL, role: "authenticated", aud: "authenticated", exp: now + 3600, iat: now, session_id: `e2e-${serial}` };
  return `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url(payload)}.e2e-signature`;
}

const STAFF_USER = {
  id: STAFF_USER_ID,
  aud: "authenticated",
  role: "authenticated",
  email: STAFF_EMAIL,
  app_metadata: { provider: "email" },
  user_metadata: {},
  created_at: "2026-11-01T09:00:00Z",
};

/**
 * Just enough of Supabase for sign-in: the password and refresh grants, the
 * user lookup, sign-out, the staff role and the kit's throttle and audit
 * writes. It records what it saw so the flows can assert on it (for example
 * that the Turnstile token reached Supabase). Unknown paths answer 404 and
 * are recorded, so an unexpected call shows up in the results.
 */
function startMockSupabase() {
  const state = { validTokens: new Set(), serial: 0, captchaTokens: [], audit: [], dataReads: [], unexpected: [], role: "host" };

  function session() {
    state.serial += 1;
    const access = makeAccessToken(state.serial);
    state.validTokens.add(access);
    return {
      access_token: access,
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: `e2e-refresh-${state.serial}`,
      user: STAFF_USER,
    };
  }

  function bearer(req) {
    const header = req.headers.authorization ?? "";
    return header.startsWith("Bearer ") ? header.slice(7) : "";
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    const url = new URL(req.url ?? "/", MOCK_SUPABASE_URL);
    const send = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(payload === undefined ? "" : JSON.stringify(payload));
    };

    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
      state.captchaTokens.push(body.gotrue_meta_security?.captcha_token ?? null);
      if (body.email === STAFF_EMAIL && body.password === STAFF_PASSWORD) return send(200, session());
      return send(400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
    }
    if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "refresh_token") {
      return send(200, session());
    }
    if (url.pathname === "/auth/v1/user" && req.method === "GET") {
      if (state.validTokens.has(bearer(req))) return send(200, STAFF_USER);
      return send(403, { code: 403, error_code: "bad_jwt", msg: "invalid JWT" });
    }
    if (url.pathname === "/auth/v1/logout") {
      state.validTokens.delete(bearer(req));
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === "/rest/v1/rpc/current_staff_role") {
      return send(200, state.validTokens.has(bearer(req)) ? state.role : null);
    }
    if (url.pathname === "/rest/v1/rpc/kit_auth_throttle") return send(200, 0);
    if (url.pathname === "/rest/v1/auth_audit" && req.method === "POST") {
      state.audit.push(...(Array.isArray(body) ? body : [body]));
      res.writeHead(201);
      return res.end();
    }
    // Server-rendered pages read games and venues with the service role; the
    // browser flows mock the app's own API instead, so these answer empty.
    if (req.method === "GET" && /^\/rest\/v1\/(live_sessions|brands)$/.test(url.pathname)) {
      state.dataReads.push(url.pathname);
      return send(200, []);
    }
    state.unexpected.push(`${req.method} ${url.pathname}`);
    return send(404, { message: "not mocked" });
  });

  return new Promise((resolveStart) => {
    server.listen(MOCK_SUPABASE_PORT, HOST, () => resolveStart({ server, state }));
  });
}

/**
 * Stands in for Cloudflare's Turnstile script: renders a widget that is
 * solved at once and puts a test token in the form, as the real one does.
 */
async function installTurnstileStub(context) {
  await context.route("https://challenges.cloudflare.com/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: `window.turnstile = {
        render: function (el, opts) {
          var input = document.createElement("input");
          input.type = "hidden";
          input.name = opts["response-field-name"] || "cf-turnstile-response";
          input.value = ${JSON.stringify(TURNSTILE_TEST_TOKEN)};
          el.appendChild(input);
          setTimeout(function () { if (opts.callback) opts.callback(input.value); }, 0);
          return "e2e-widget";
        },
        reset: function () {},
        remove: function () {}
      };`,
    });
  });
}

/** A browser context that is already signed in (the session cookies from the sign-in flow). */
async function newStaffContext(browser, storageState, options = {}) {
  const context = await browser.newContext({ ...options, storageState });
  await installTurnstileStub(context);
  return context;
}

async function signInThroughLoginPage(page, password = STAFF_PASSWORD) {
  await page.getByLabel("Email address").fill(STAFF_EMAIL);
  await page.getByLabel("Password").fill(password);
  await page.locator('[data-turnstile-status="ready"], [data-turnstile-status="solved"]').waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: "Sign in" }).click();
}

function makeNodeOptions() {
  const existing = process.env.NODE_OPTIONS?.trim() ?? "";
  const localStorageFlag = "--localstorage-file=.next/node-localstorage.json";
  if (existing.includes("--localstorage-file")) return existing;
  return `${existing} ${localStorageFlag}`.trim();
}

async function waitForServerReady(timeoutMs = 120_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      // /login is public and compiles the auth screens, so it is the first
      // page that answers 200 once the server is ready.
      const res = await fetch(`${BASE_URL}/login`, { cache: "no-store" });
      if (res.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${BASE_URL}`);
}

function startAppServer() {
  const nextScript = resolve(process.cwd(), "scripts", "next-with-localstorage.mjs");
  const child = spawn(process.execPath, [nextScript, "dev", "--hostname", HOST, "--port", String(PORT)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...AUTH_TEST_ENV,
      NODE_OPTIONS: makeNodeOptions(),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  child.stdout?.on("data", (chunk) => process.stdout.write(`[next] ${chunk}`));
  child.stderr?.on("data", (chunk) => process.stderr.write(`[next] ${chunk}`));

  return child;
}

async function stopAppServer(child) {
  if (child.exitCode !== null || child.signalCode) return;

  const signalTarget = process.platform === "win32" ? child.pid : -child.pid;
  try {
    if (signalTarget) process.kill(signalTarget, "SIGTERM");
  } catch {}

  const startedAt = Date.now();
  while (child.exitCode === null && Date.now() - startedAt < 10_000) {
    await sleep(100);
  }
  if (child.exitCode === null) {
    try {
      if (signalTarget) process.kill(signalTarget, "SIGKILL");
    } catch {}
  }
}

function makeSongList(prefix, count = 26) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    return `${prefix} Artist ${n} - ${prefix} Song ${n}`;
  }).join("\n");
}

async function waitUntilEnabled(locator, timeoutMs = 10_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (!(await locator.isDisabled())) return;
    await sleep(100);
  }
  throw new Error("Timed out waiting for submit button to enable.");
}

async function installSpotifyMocks(context, options) {
  const state = {
    connected: options.initialConnected,
    statusCalls: 0,
    authorizeCalls: 0,
    createCalls: 0,
    disconnectCalls: 0,
  };

  await context.route("**/api/spotify/status", async (route) => {
    state.statusCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ connected: state.connected }),
      headers: { "Cache-Control": "no-store" },
    });
  });

  await context.route("**/api/spotify/authorize", async (route) => {
    state.authorizeCalls += 1;
    state.connected = true;
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><body><script>
        (function () {
          try {
            if (window.opener) {
              window.opener.postMessage({ type: "spotify-auth", ok: true, error: null }, window.location.origin);
            }
          } catch (e) {}
          try { window.close(); } catch (e) {}
        })();
      </script></body></html>`,
    });
  });

  await context.route("**/api/spotify/create-playlist", async (route) => {
    state.createCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({
        playlists: [
          {
            gameNumber: 1,
            theme: "General 70's to 2010's",
            playlistId: "mock-game-1",
            playlistName: "Music Bingo Game 1",
            playlistUrl: "https://open.spotify.com/playlist/mock-game-1",
            totalSongs: 26,
            addedCount: 26,
            notFoundCount: 0,
            notFound: [],
          },
          {
            gameNumber: 2,
            theme: "General 70's to 2010's",
            playlistId: "mock-game-2",
            playlistName: "Music Bingo Game 2",
            playlistUrl: "https://open.spotify.com/playlist/mock-game-2",
            totalSongs: 26,
            addedCount: 26,
            notFoundCount: 0,
            notFound: [],
          },
        ],
      }),
    });
  });

  await context.route("**/api/spotify/disconnect", async (route) => {
    state.disconnectCalls += 1;
    state.connected = false;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ ok: true }),
    });
  });

  return state;
}

async function installSpotifyLiveMocks(context, options = {}) {
  const state = {
    connected: options.initialConnected ?? true,
    canControlPlayback: options.canControlPlayback ?? true,
    statusCalls: 0,
    commandCalls: 0,
    activeGame: 1,
    trackIndex: 0,
    progressMs: 0,
    isPlaying: false,
    /** Every command payload the host sent, oldest first. */
    commands: [],
    /** Optional (payload) => ({ status, body }) | null, to answer as Spotify would when it refuses. */
    commandOverride: null,
    /** Devices the speaker picker lists (GET /api/spotify/live/devices). */
    devices: [],
    /** When set, /status reports this as the active device instead of the default laptop. */
    activeDeviceOverride: null,
  };

  const tracksByGame = {
    1: [
      { trackId: "track-g1-1", title: "Flow Live Song One", artist: "Flow Live Artist A" },
      { trackId: "track-g1-2", title: "Flow Live Song Two", artist: "Flow Live Artist B" },
    ],
    2: [
      { trackId: "track-g2-1", title: "Flow Live Song Three", artist: "Flow Live Artist C" },
      { trackId: "track-g2-2", title: "Flow Live Song Four", artist: "Flow Live Artist D" },
    ],
  };

  await context.route("**/api/spotify/playlist/*/tracks", async (route) => {
    const parts = new URL(route.request().url()).pathname.split("/");
    const playlistId = parts.at(-2) ?? "";
    const gameNumber = playlistId.includes("2") ? 2 : 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ tracks: tracksByGame[gameNumber] ?? tracksByGame[1] }),
    });
  });

  const currentTrack = () => {
    const tracks = tracksByGame[state.activeGame] ?? tracksByGame[1];
    return tracks[state.trackIndex % tracks.length];
  };

  const buildSnapshot = () => {
    const track = currentTrack();
    return {
      connected: state.connected,
      canControlPlayback: state.canControlPlayback,
      activeDevice: state.activeDeviceOverride
        ? state.activeDeviceOverride
        : state.canControlPlayback
        ? {
          id: "device-1",
          name: "Mock Laptop",
          type: "Computer",
          isActive: true,
          isRestricted: false,
        }
        : null,
      playback: {
        trackId: track.trackId,
        title: track.title,
        artist: track.artist,
        albumImageUrl: "https://example.com/mock-cover.jpg",
        progressMs: state.progressMs,
        durationMs: 180000,
        isPlaying: state.isPlaying,
      },
      warnings: state.canControlPlayback ? [] : ["Manual host control mode active."],
    };
  };

  await context.route("**/api/spotify/live/status", async (route) => {
    state.statusCalls += 1;
    if (state.isPlaying) {
      state.progressMs += 12_000;
      if (state.progressMs > 35_000) state.progressMs = 35_000;
    }

    await route.fulfill({
      status: state.connected ? 200 : 401,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify(
        state.connected
          ? buildSnapshot()
          : { connected: false, canControlPlayback: false, activeDevice: null, playback: null, warnings: ["Spotify disconnected"] }
      ),
    });
  });

  await context.route("**/api/spotify/live/devices", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ devices: state.devices }),
    });
  });

  await context.route("**/api/spotify/live/command", async (route) => {
    state.commandCalls += 1;
    const payload = route.request().postDataJSON?.() ?? {};
    const action = payload.action;
    state.commands.push(payload);

    const override = state.commandOverride?.(payload) ?? null;
    if (override) {
      await route.fulfill({
        status: override.status,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({ action, ...buildSnapshot(), ...override.body }),
      });
      return;
    }

    if (!state.connected) {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({ ok: false, error: { code: "TOKEN_INVALID", message: "Spotify disconnected" } }),
      });
      return;
    }

    if (!state.canControlPlayback) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({
          ok: false,
          action,
          ...buildSnapshot(),
          error: { code: "NO_ACTIVE_DEVICE", message: "Manual host control mode active." },
        }),
      });
      return;
    }

    if (action === "play_game") {
      const playlistId = String(payload.playlistId ?? "");
      state.activeGame = playlistId.includes("2") ? 2 : 1;
      state.trackIndex = 0;
      state.progressMs = 0;
      state.isPlaying = true;
    } else if (action === "pause") {
      state.isPlaying = false;
    } else if (action === "resume") {
      state.isPlaying = true;
    } else if (action === "next") {
      const tracks = tracksByGame[state.activeGame] ?? tracksByGame[1];
      state.trackIndex = (state.trackIndex + 1) % tracks.length;
      state.progressMs = 0;
      state.isPlaying = true;
    } else if (action === "previous") {
      const tracks = tracksByGame[state.activeGame] ?? tracksByGame[1];
      state.trackIndex = (state.trackIndex - 1 + tracks.length) % tracks.length;
      state.progressMs = 0;
      state.isPlaying = true;
    } else if (action === "seek") {
      state.progressMs = Math.max(0, Number(payload.positionMs ?? 0));
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({
        ok: true,
        action,
        ...buildSnapshot(),
      }),
    });
  });

  return state;
}

/**
 * State shared by several browser contexts (the laptop and the phone), so two
 * consoles see one game: the sessions, the saved runtimes and versions, the
 * control lock (held by a device, with the server's "silent for N seconds"
 * rule) and the phone remote's queue. `timeScale` multiplies the time the
 * stand-in reports as silent, so a flow can wait seconds, not 30, for the
 * takeover rule (the app's own 30 second constants are untouched).
 */
function makeSharedAppState({ sessions = [], timeScale = 1 } = {}) {
  return {
    sessions: new Map(sessions.map((session) => [session.id, session])),
    runtimes: new Map(),
    versions: new Map(),
    control: { controllerId: null, seenAt: 0, timeScale, dropRelease: false },
    intents: [],
    nextIntentId: 1,
    intentLog: [],
  };
}

async function installAppDataMocks(context, options = {}) {
  const shared = options.shared ?? null;
  const sessions = shared?.sessions ?? new Map((options.sessions ?? []).map((session) => [session.id, session]));
  const runtimes = shared?.runtimes ?? new Map();
  // The server's runtime version per game (spec M-9): every landed save bumps it.
  const versions = shared?.versions ?? new Map();
  const versionOf = (sessionId) => versions.get(sessionId) ?? 0;
  const jsonHeaders = { "Cache-Control": "no-store" };
  // Lets a flow make the host's saves fail: null (saves land) or a function
  // returning { status, body } for the next save.
  const saveFailure = { next: options.saveFailure ?? null };

  await context.route(
    (url) => url.pathname === "/api/brands",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: jsonHeaders,
        body: JSON.stringify([]),
      });
    }
  );

  await context.route(
    (url) => url.pathname === "/api/sessions",
    async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify([...sessions.values()]),
        });
        return;
      }
      if (method === "PUT") {
        const payload = route.request().postDataJSON?.();
        if (payload?.id) sessions.set(payload.id, payload);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify(payload ?? {}),
        });
        return;
      }
      await route.fulfill({ status: 405, body: "Method not allowed" });
    }
  );

  await context.route(
    (url) => /^\/api\/sessions\/[^/]+\/links$/.test(url.pathname),
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const sessionId = decodeURIComponent(parts.at(-2) ?? "");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: jsonHeaders,
        body: JSON.stringify(route.request().method() === "DELETE"
          ? { ok: true, generation: 2 }
          : {
            hostUrl: `${BASE_URL}/host/${sessionId}`,
            displayUrl: `${BASE_URL}/display/${sessionId}`,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          }),
      });
    }
  );

  // The server-held control lock: this stand-in always grants it, unless the
  // flow shares state between contexts, when it behaves like the server's lock.
  const silentSeconds = () => {
    const c = shared.control;
    return c.controllerId ? Math.floor(((Date.now() - c.seenAt) * c.timeScale) / 1000) : null;
  };
  await context.route(
    (url) => /^\/api\/sessions\/[^/]+\/control$/.test(url.pathname),
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const sessionId = decodeURIComponent(parts.at(-2) ?? "");
      if (!shared) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify({ ok: true, version: versionOf(sessionId) }),
        });
        return;
      }
      const c = shared.control;
      const device = route.request().headers()["x-host-device"] ?? null;
      const method = route.request().method();
      const answer = (status, body) =>
        route.fulfill({ status, contentType: "application/json", headers: jsonHeaders, body: JSON.stringify(body) });
      const refused = () =>
        answer(409, { ok: false, reason: "not_controller", version: versionOf(sessionId), secondsSinceSeen: silentSeconds() });
      if (method === "DELETE") {
        if (c.controllerId === device && !c.dropRelease) {
          c.controllerId = null;
          c.seenAt = 0;
        }
        await answer(200, { ok: true, version: versionOf(sessionId) });
      } else if (method === "POST") {
        const silent = silentSeconds();
        if (c.controllerId === null || c.controllerId === device || (silent !== null && silent >= 30)) {
          c.controllerId = device;
          c.seenAt = Date.now();
          await answer(200, { ok: true, version: versionOf(sessionId) });
        } else {
          await refused();
        }
      } else if (c.controllerId === device) {
        c.seenAt = Date.now();
        await answer(200, { ok: true, version: versionOf(sessionId) });
      } else {
        await refused();
      }
    }
  );

  // The phone remote's queue (migration 20261211170000). Without shared
  // state it accepts and discards, and the console in control finds it empty.
  await context.route(
    (url) => /^\/api\/sessions\/[^/]+\/intents$/.test(url.pathname),
    async (route) => {
      const payload = route.request().postDataJSON?.() ?? {};
      if (shared) {
        const id = shared.nextIntentId++;
        shared.intents.push({ id, action: payload.action, args: payload.args ?? {} });
        shared.intentLog.push({ action: payload.action, args: payload.args ?? {} });
      }
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        headers: jsonHeaders,
        body: JSON.stringify({ ok: true, id: shared ? shared.nextIntentId - 1 : 0 }),
      });
    }
  );
  await context.route(
    (url) => /^\/api\/sessions\/[^/]+\/intents\/claim$/.test(url.pathname),
    async (route) => {
      const device = route.request().headers()["x-host-device"] ?? null;
      if (shared && shared.control.controllerId !== device) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify({ ok: false, reason: "not_controller" }),
        });
        return;
      }
      const intents = shared ? shared.intents.splice(0) : [];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: jsonHeaders,
        body: JSON.stringify({ ok: true, intents }),
      });
    }
  );

  await context.route(
    (url) => /^\/api\/sessions\/[^/]+$/.test(url.pathname),
    async (route) => {
      const url = new URL(route.request().url());
      const sessionId = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
      const method = route.request().method();
      if (method === "GET") {
        const session = sessions.get(sessionId);
        await route.fulfill({
          status: session ? 200 : 404,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify(session ? { ...session, brand: null } : { error: "Session not found." }),
        });
        return;
      }
      if (method === "DELETE") {
        sessions.delete(sessionId);
        runtimes.delete(sessionId);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify({ ok: true }),
        });
        return;
      }
      await route.fulfill({ status: 405, body: "Method not allowed" });
    }
  );

  await context.route(
    (url) => /^\/api\/sessions\/[^/]+\/commands$/.test(url.pathname),
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const sessionId = decodeURIComponent(parts.at(-2) ?? "");
      const payload = route.request().postDataJSON?.();
      if (saveFailure.next) {
        const failure = saveFailure.next();
        await route.fulfill({
          status: failure.status,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify(failure.body),
        });
        return;
      }
      if (shared) {
        const device = route.request().headers()["x-host-device"] ?? null;
        if (shared.control.controllerId !== device) {
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            headers: jsonHeaders,
            body: JSON.stringify({ ok: false, reason: "not_controller", secondsSinceSeen: silentSeconds() }),
          });
          return;
        }
        shared.control.seenAt = Date.now();
      }
      if (payload?.expectedVersion !== versionOf(sessionId)) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify({ ok: false, reason: "conflict", version: versionOf(sessionId) }),
        });
        return;
      }
      if (payload?.runtime) runtimes.set(sessionId, payload.runtime);
      versions.set(sessionId, versionOf(sessionId) + 1);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: jsonHeaders,
        body: JSON.stringify({ ok: true, version: versionOf(sessionId) }),
      });
    }
  );

  await context.route(
    (url) => /^\/api\/sessions\/[^/]+\/runtime$/.test(url.pathname),
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const sessionId = decodeURIComponent(parts.at(-2) ?? "");
      const method = route.request().method();
      if (method === "GET") {
        const known = sessions.has(sessionId);
        await route.fulfill({
          status: known ? 200 : 404,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify(known
            ? { runtime: runtimes.get(sessionId) ?? null, version: versionOf(sessionId) }
            : { error: "Session not found." }),
        });
        return;
      }
      await route.fulfill({ status: 405, body: "Method not allowed" });
    }
  );

  await context.route(
    (url) => /^\/api\/display\/[^/]+\/snapshot$/.test(url.pathname),
    async (route) => {
      const parts = new URL(route.request().url()).pathname.split("/");
      const sessionId = decodeURIComponent(parts.at(-2) ?? "");
      const session = sessions.get(sessionId);
      const runtime = runtimes.get(sessionId);
      await route.fulfill({
        status: session ? 200 : 404,
        contentType: "application/json",
        headers: jsonHeaders,
        body: JSON.stringify(session
          ? { session, runtime: runtime ?? makeEmptyRuntimeFixture(sessionId), runtimeVersion: versionOf(sessionId), brand: null }
          : { error: "Session not found." }),
      });
    }
  );

  return { saveFailure, runtimes, versions };
}

async function openPrep(page) {
  await page.goto(`${BASE_URL}/prep`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Event Setup" }).waitFor();
}

async function fillCurrentGameStep(page, songs, { challenge = true } = {}) {
  await page.locator("textarea").fill(songs);
  await page.locator("text=26 songs").first().waitFor();
  // Challenge songs are optional (13 November 2026): leave every row on None.
  if (!challenge) return;

  // The After Hours wizard renders challenge songs as a Sing/Dance segmented
  // toggle + a song <select> per row (defaulting to "None"). Pick the first
  // real option in the first challenge row so generation isn't blocked.
  const firstChallenge = page.locator(".chal-row select").first();
  await firstChallenge.waitFor();
  assert.equal(await firstChallenge.isDisabled(), false, "Challenge song select should be enabled after songs");
  const values = await firstChallenge
    .locator("option")
    .evaluateAll((opts) => opts.map((o) => o.value).filter((v) => v));
  assert.ok(values.length > 0, "Challenge song select should have song options after songs are entered");
  await firstChallenge.selectOption(values[0]);
  assert.notEqual(await firstChallenge.inputValue(), "", "A challenge song should be selected");
}

async function fillPrepWizardToGenerate(page, game1Songs, game2Songs) {
  await openPrep(page);

  await page.getByRole("button", { name: /Next: Game 1/i }).click();
  await page.getByRole("heading", { name: /Game 1/i }).waitFor();
  await fillCurrentGameStep(page, game1Songs);
  await waitUntilEnabled(page.getByRole("button", { name: /Next: Game 2/i }));
  await page.getByRole("button", { name: /Next: Game 2/i }).click();

  await page.getByRole("heading", { name: /Game 2/i }).waitFor();
  // Game 2 has no challenge song, so every generate flow proves a night
  // without one can still be generated.
  await fillCurrentGameStep(page, game2Songs, { challenge: false });
  await waitUntilEnabled(page.getByRole("button", { name: /Next: Generate/i }));
  await page.getByRole("button", { name: /Next: Generate/i }).click();

  await page.getByRole("heading", { name: /Generate/i }).waitFor();
}

async function runFlow(results, name, fn) {
  process.stdout.write(`\n[flow] ${name}\n`);
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`[pass] ${name}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    results.push({ name, ok: false, message });
    process.stderr.write(`[fail] ${name}\n${message}\n`);
  }
}

async function validateDownloadedBundle(zipPath) {
  let zip;
  let lastError = null;

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const zipRaw = await readFile(zipPath);
      zip = await JSZip.loadAsync(zipRaw);
      break;
    } catch (error) {
      lastError = error;
      if (attempt === 5) break;
      await sleep(200);
    }
  }

  if (!zip) {
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Unable to parse generated event bundle ZIP: ${message}`);
  }
  const files = Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name);

  assert.equal(files.length, 3, `Expected 3 files in bundle, got ${files.length}: ${files.join(", ")}`);

  const game1Pdf = files.find((name) => /^music-bingo-game-1-.*\.pdf$/.test(name));
  const game2Pdf = files.find((name) => /^music-bingo-game-2-.*\.pdf$/.test(name));
  const clipboard = files.find((name) => /^event-clipboard-.*\.docx$/.test(name));
  const runSheet = files.find((name) => /^run-sheet-.*\.pdf$/.test(name));

  assert.ok(game1Pdf, `Missing game 1 PDF in bundle: ${files.join(", ")}`);
  assert.ok(game2Pdf, `Missing game 2 PDF in bundle: ${files.join(", ")}`);
  assert.ok(!clipboard, `Clipboard DOCX should not be included in bundle: ${files.join(", ")}`);
  assert.ok(runSheet, `Missing run-sheet PDF in bundle: ${files.join(", ")}`);

  const game1Bytes = await zip.file(game1Pdf).async("nodebuffer");
  const game2Bytes = await zip.file(game2Pdf).async("nodebuffer");
  const runSheetBytes = await zip.file(runSheet).async("nodebuffer");

  assert.equal(game1Bytes.subarray(0, 4).toString("utf8"), "%PDF", "Game 1 file is not a valid PDF");
  assert.equal(game2Bytes.subarray(0, 4).toString("utf8"), "%PDF", "Game 2 file is not a valid PDF");
  assert.equal(runSheetBytes.subarray(0, 4).toString("utf8"), "%PDF", "Run-sheet file is not a valid PDF");

  // Lock the What's-On interleave: each card sheet is followed by a What's-On
  // page, so a game PDF has an even page count >= 2. Guards against a regression
  // to per-card re-rendering or a dropped events page (the perf fix).
  const game1Doc = await PDFDocument.load(game1Bytes);
  const game1Pages = game1Doc.getPageCount();
  assert.ok(
    game1Pages >= 2 && game1Pages % 2 === 0,
    `Game 1 PDF should interleave a What's-On page after each card sheet (even page count >= 2), got ${game1Pages}`,
  );
}

function makeLiveSessionFixture(sessionId = "flow-live-session") {
  return {
    version: "music-bingo-live-session-v1",
    id: sessionId,
    name: "Flow Live Session",
    createdAt: new Date("2026-02-22T10:00:00.000Z").toISOString(),
    eventDateInput: "2026-03-01",
    eventDateDisplay: "March 1st 2026",
    revealConfig: {
      albumMs: 10000,
      titleMs: 20000,
      artistMs: 25000,
      nextMs: 30000,
    },
    games: [
      {
        gameNumber: 1,
        theme: "General 70's to 2010's",
        playlistId: "mock-game-1",
        playlistName: "Music Bingo Game 1",
        playlistUrl: "https://open.spotify.com/playlist/mock-game-1",
        totalSongs: 26,
        addedCount: 26,
      },
      {
        gameNumber: 2,
        theme: "General 70's to 2010's",
        playlistId: "mock-game-2",
        playlistName: "Music Bingo Game 2",
        playlistUrl: "https://open.spotify.com/playlist/mock-game-2",
        totalSongs: 26,
        addedCount: 26,
      },
    ],
  };
}

function makeEmptyRuntimeFixture(sessionId) {
  return {
    version: "music-bingo-live-runtime-v1",
    sessionId,
    mode: "idle",
    activeGameNumber: null,
    spotifyControlAvailable: true,
    currentTrack: null,
    playedTracks: [],
    revealState: {
      showAlbum: false,
      showTitle: false,
      showArtist: false,
      shouldAdvance: false,
    },
    revealConfig: {
      albumMs: 10000,
      titleMs: 20000,
      artistMs: 25000,
      nextMs: 30000,
    },
    advanceTriggeredForTrackId: null,
    warningMessage: null,
    isChallengeSong: false,
    challengeType: null,
    challengeBonusPoints: 10,
    teamScores: [],
    scoreToast: null,
    winnersRevealCount: 0,
    preBreakTrackId: null,
    preBreakPlaylistId: null,
    extensionMs: 0,
    freePlay: false,
    isIntroSong: false,
    introPlayed: false,
    updatedAtMs: 0,
  };
}

async function main() {
  await mkdir(OUTPUT_DIR, { recursive: true });

  const songListA = makeSongList("FlowA");
  const songListB = makeSongList("FlowB");
  const flowResults = [];

  const supabase = await startMockSupabase();
  const server = startAppServer();
  let browser;

  try {
    await waitForServerReady();
    // E2E_BROWSER=webkit runs the flows in Safari's engine (the host console runs on an iPhone).
    browser = await (process.env.E2E_BROWSER === "webkit" ? webkit : chromium).launch({ headless: true });

    // ---------------------------------------------------------- sign-in (M-8)
    const authContext = await browser.newContext();
    await installTurnstileStub(authContext);
    const authPage = await authContext.newPage();

    await runFlow(flowResults, "Flow A1: Signed out, every staff page sends you to sign in and the API refuses", async () => {
      for (const path of ["/prep", "/host", "/brands", "/admin", "/account"]) {
        await authPage.goto(`${BASE_URL}${path}`, { waitUntil: "domcontentloaded" });
        await authPage.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
        assert.equal(new URL(authPage.url()).searchParams.get("next"), path, `${path} should come back after sign-in`);
      }
      await authPage.getByRole("heading", { name: "Staff sign in" }).waitFor();
      // The real routes, not the browser mocks: page.request bypasses context.route.
      for (const path of ["/api/sessions", "/api/spotify/status", "/api/brands"]) {
        const res = await authPage.request.get(`${BASE_URL}${path}`);
        assert.equal(res.status(), 401, `${path} should refuse a signed-out caller`);
      }
      const cross = await authPage.request.put(`${BASE_URL}/api/sessions`, { data: {}, headers: { origin: "https://evil.example" } });
      assert.equal(cross.status(), 403, "a cross-site save should be refused");
    });

    await runFlow(flowResults, "Flow A1b: The front page shows the kit's three tiles, and Host console asks a signed-out visitor to sign in", async () => {
      await authPage.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
      assert.equal(new URL(authPage.url()).pathname, "/", "the front page should no longer redirect");
      await authPage.getByRole("heading", { name: "Music Bingo" }).waitFor();
      const tiles = authPage.getByRole("navigation", { name: "Where to go" });
      for (const [label, href] of [["Host console", "/host"], ["Pub TV", "/tv"], ["Admin", "/admin"]]) {
        assert.equal(await tiles.getByRole("link", { name: new RegExp(label) }).getAttribute("href"), href);
      }
      // No events key in this run, so no sister night is advertised.
      assert.equal(await authPage.getByRole("navigation", { name: "Other nights" }).count(), 0);
      await tiles.getByRole("link", { name: /Host console/ }).click();
      await authPage.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
      assert.equal(new URL(authPage.url()).searchParams.get("next"), "/host");
    });

    await runFlow(flowResults, "Flow A2: A wrong password is refused with the kit's message", async () => {
      await authPage.goto(`${BASE_URL}/login?next=%2Fhost`, { waitUntil: "networkidle" });
      await signInThroughLoginPage(authPage, "not-the-password");
      await authPage.getByText(/That email and password did not work/i).waitFor({ timeout: 15_000 });
      assert.equal(new URL(authPage.url()).pathname, "/login");
    });

    await runFlow(flowResults, "Flow A3: A host signs in, lands back on the games list and cannot open Staff", async () => {
      await authPage.goto(`${BASE_URL}/login?next=%2Fhost`, { waitUntil: "networkidle" });
      await signInThroughLoginPage(authPage);
      await authPage.waitForURL((url) => url.pathname === "/host", { timeout: 30_000 });
      assert.equal(supabase.state.captchaTokens.at(-1), TURNSTILE_TEST_TOKEN, "the Turnstile token should reach Supabase");
      assert.ok(
        supabase.state.audit.some((row) => row.event === "sign_in" && row.outcome === "success"),
        "a successful sign-in should be audited"
      );
      const res = await authPage.request.get(`${BASE_URL}/api/spotify/status`);
      assert.notEqual(res.status(), 401, "a signed-in host should get past the API gate");
      await authPage.goto(`${BASE_URL}/admin`, { waitUntil: "domcontentloaded" });
      await authPage.waitForURL((url) => url.pathname === "/host", { timeout: 30_000 });
      await authPage.goto(`${BASE_URL}/account`, { waitUntil: "networkidle" });
      await authPage.getByText(STAFF_EMAIL).waitFor();
    });

    const staffState = await authContext.storageState();

    const flow123Context = await newStaffContext(browser, staffState, { acceptDownloads: true });
    await installAppDataMocks(flow123Context);
    const spotifyFlow123 = await installSpotifyMocks(flow123Context, { initialConnected: false });
    const flow123Page = await flow123Context.newPage();

    await runFlow(flowResults, "Flow 1: Empty game step blocks progression", async () => {
      await openPrep(flow123Page);
      await flow123Page.getByRole("button", { name: /Next: Game 1/i }).click();
      await flow123Page.getByRole("heading", { name: /Game 1/i }).waitFor();

      const nextButton = flow123Page.getByRole("button", { name: /Next: Game 2/i });
      assert.equal(await nextButton.isDisabled(), true, "Game 1 next button should be disabled before songs");

      const selects = flow123Page.locator("select");
      assert.equal(await selects.nth(0).isDisabled(), true, "Challenge type should be disabled initially");
      assert.equal(await selects.nth(1).isDisabled(), true, "Challenge song should be disabled initially");
    });

    await runFlow(flowResults, "Flow 2: Valid songs parse through the prep wizard", async () => {
      await fillCurrentGameStep(flow123Page, songListA);

      await waitUntilEnabled(flow123Page.getByRole("button", { name: /Next: Game 2/i }));
      await flow123Page.getByRole("button", { name: /Next: Game 2/i }).click();

      await flow123Page.getByRole("heading", { name: /Game 2/i }).waitFor();
      await fillCurrentGameStep(flow123Page, songListB);

      await waitUntilEnabled(flow123Page.getByRole("button", { name: /Next: Generate/i }));
      await flow123Page.getByRole("button", { name: /Next: Generate/i }).click();

      await flow123Page.getByRole("heading", { name: /Generate/i }).waitFor();
      assert.equal(
        await flow123Page.getByRole("button", { name: "Create Spotify Playlists" }).isDisabled(),
        true,
        "Spotify playlist creation should require connection first"
      );
      await waitUntilEnabled(flow123Page.getByRole("button", { name: /Download Only/i }));
    });

    await runFlow(flowResults, "Flow 3: Spotify playlist and event-pack flow succeeds", async () => {
      await mkdir(OUTPUT_DIR, { recursive: true });
      await rm(DOWNLOAD_PATH, { force: true });

      await flow123Page.getByRole("button", { name: "Connect Spotify" }).click();
      await flow123Page.getByRole("button", { name: "Disconnect" }).waitFor({ timeout: 10_000 });
      assert.equal(spotifyFlow123.authorizeCalls, 1, "Connect flow should trigger exactly one Spotify auth popup");

      const createButton = flow123Page.getByRole("button", { name: "Create Spotify Playlists" });
      await waitUntilEnabled(createButton);
      await createButton.click();
      await flow123Page.getByRole("link", { name: /Open/i }).first().waitFor({ timeout: 10_000 });
      assert.equal(spotifyFlow123.createCalls, 1, "Playlist creation request should be called once");

      const matchedRows = flow123Page.getByText(/26\/26 tracks/);
      await matchedRows.first().waitFor({ timeout: 10_000 });
      assert.ok(await matchedRows.count() >= 2, "Expected playlist summary for both games");

      const generateButton = flow123Page.getByRole("button", { name: "Generate Event Pack" });
      const [download, packResponse] = await Promise.all([
        flow123Page.waitForEvent("download", { timeout: 120_000 }),
        flow123Page.waitForResponse((response) => response.url().endsWith("/api/generate")),
        generateButton.click(),
      ]);

      await download.saveAs(DOWNLOAD_PATH);
      await validateDownloadedBundle(DOWNLOAD_PATH);
      assert.ok(packResponse.headers()["x-music-bingo-qr-status"], "Pack response must expose feed status");

      // Both download controls must surface promotional failures while keeping the pack available.
      const packBytes = await readFile(DOWNLOAD_PATH);
      for (const [buttonName, status, notice] of [
        ["Generate Event Pack", "error", "Upcoming events could not be loaded."],
        ["Download Only", "missing_config", "Upcoming events: the event feed is not configured."],
      ]) {
        await flow123Page.route("**/api/generate", (route) => route.fulfill({
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-disposition": 'attachment; filename="test-event-pack.zip"',
            "x-music-bingo-qr-status": status,
            "x-music-bingo-events-requested": "4",
            "x-music-bingo-events-count": "0",
            "x-music-bingo-events-with-url": "0",
          },
          body: packBytes,
        }));
        await Promise.all([
          flow123Page.waitForEvent("download"),
          flow123Page.getByRole("button", { name: buttonName, exact: true }).click(),
        ]);
        await flow123Page.getByText(notice, { exact: false }).waitFor();
        await flow123Page.unroute("**/api/generate");
      }
    });

    await flow123Context.close();

    const flow4Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow4Context);
    await installSpotifyMocks(flow4Context, { initialConnected: false });
    const flow4Page = await flow4Context.newPage();

    await runFlow(flowResults, "Flow 4: Invalid inputs keep generation blocked", async () => {
      await openPrep(flow4Page);

      const countInput = flow4Page.getByRole("spinbutton").first();
      const setupNext = flow4Page.getByRole("button", { name: /Next: Game 1/i });

      await countInput.fill("1001");
      await sleep(200);
      assert.equal(await setupNext.isDisabled(), true, "Setup next should stay disabled when page count is out of range");

      await countInput.fill("40");
      await waitUntilEnabled(setupNext);
      await setupNext.click();

      const textarea = flow4Page.locator("textarea");
      const gameNext = flow4Page.getByRole("button", { name: /Next: Game 2/i });
      await textarea.fill("Invalid Song Format\nStill Invalid");
      await flow4Page.locator("text=0 songs").first().waitFor();
      assert.equal(await gameNext.isDisabled(), true, "Game next should stay disabled with malformed song input");

      await textarea.fill(songListA);
      await waitUntilEnabled(gameNext);
    });

    await flow4Context.close();

    const flowConnectedPrepContext = await newStaffContext(browser, staffState);
    await installAppDataMocks(flowConnectedPrepContext);
    await installSpotifyMocks(flowConnectedPrepContext, { initialConnected: true });
    const flowConnectedPrepPage = await flowConnectedPrepContext.newPage();

    await runFlow(flowResults, "Flow 5: Connected Spotify user can proceed without intro songs", async () => {
      await openPrep(flowConnectedPrepPage);
      await flowConnectedPrepPage.getByRole("button", { name: /Next: Game 1/i }).click();
      await flowConnectedPrepPage.getByRole("heading", { name: /Game 1/i }).waitFor();
      await fillCurrentGameStep(flowConnectedPrepPage, songListA);

      await waitUntilEnabled(flowConnectedPrepPage.getByRole("button", { name: /Next: Game 2/i }));
    });

    await flowConnectedPrepContext.close();

    const flow5Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow5Context);
    const spotifyFlow5 = await installSpotifyMocks(flow5Context, { initialConnected: false });
    const flow5Page = await flow5Context.newPage();

    await runFlow(flowResults, "Flow 6: Connected Spotify user can disconnect", async () => {
      await fillPrepWizardToGenerate(flow5Page, songListA, songListB);

      await flow5Page.getByRole("button", { name: "Connect Spotify" }).click();
      await flow5Page.getByRole("button", { name: "Disconnect" }).waitFor({ timeout: 10_000 });

      const disconnectButton = flow5Page.getByRole("button", { name: "Disconnect" });
      await disconnectButton.click();

      await flow5Page.getByRole("button", { name: "Connect Spotify" }).waitFor({ timeout: 10_000 });
      assert.equal(spotifyFlow5.disconnectCalls, 1, "Disconnect endpoint should be called once");
    });

    await flow5Context.close();

    const flow6Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow6Context, { sessions: [makeLiveSessionFixture("flow-live-session")] });
    await installSpotifyLiveMocks(flow6Context, { canControlPlayback: true });
    await flow6Context.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, makeLiveSessionFixture("flow-live-session"));
    const flow6HostPage = await flow6Context.newPage();
    const flow6DisplayPage = await flow6Context.newPage();

    await runFlow(flowResults, "Flow 7: Host and display screens sync with reveal progression", async () => {
      await flow6HostPage.goto(`${BASE_URL}/host/flow-live-session`, { waitUntil: "domcontentloaded" });
      // The After Hours host console shows the session name in the top bar (not a heading).
      await flow6HostPage.getByText(/Flow Live Session/i).first().waitFor({ timeout: 15_000 });
      await flow6HostPage.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });

      await flow6DisplayPage.goto(`${BASE_URL}/display/flow-live-session`, { waitUntil: "domcontentloaded" });
      // The display TV renders the run-of-show screens inside a full-bleed,
      // 1920×1080 scaler (the "After Hours" TV display).
      await flow6DisplayPage.locator(".anchor-stage").waitFor({ timeout: 15_000 });
      await flow6DisplayPage.locator(".anchor-stage-scaler").first().waitFor({ timeout: 15_000 });

      const displayStyles = await flow6DisplayPage.evaluate(() => {
        const viewport = document.querySelector(".anchor-stage");
        const rect = viewport?.getBoundingClientRect();
        return {
          viewportWidth: window.innerWidth,
          shellWidth: rect?.width ?? 0,
        };
      });
      assert.ok(
        displayStyles.shellWidth >= displayStyles.viewportWidth - 1,
        `Display TV viewport should be full-bleed (viewport ${displayStyles.shellWidth}, window ${displayStyles.viewportWidth})`
      );

      await flow6HostPage.getByRole("button", { name: "Start Game 1" }).click();

      // Display (no explicit screenId from the legacy host) derives the game screen
      // and reflects the synced track + reveal progression.
      await flow6DisplayPage.locator("text=Flow Live Song One").waitFor({ timeout: 15_000 });
      await flow6DisplayPage.locator("text=Flow Live Artist A").waitFor({ timeout: 15_000 });
      await flow6DisplayPage.locator("text=Flow Live Song Two").waitFor({ timeout: 20_000 });

      // The TV and the console's preview both keep the corner logo and show
      // the game's songs played and left, adding up to the playlist's 26.
      for (const [label, scope] of [
        ["display", flow6DisplayPage.locator(".anchor-stage")],
        ["host preview", flow6HostPage.locator(".tv-frame")],
      ]) {
        await scope.locator("[data-tv-corner-logo] img").waitFor({ timeout: 15_000 });
        const countText = await scope.locator("[data-song-count]").innerText({ timeout: 15_000 });
        const counted = countText.replace(/\s+/g, " ").match(/(\d+) played · (\d+) left/i);
        assert.ok(counted, `${label} should show songs played and left (got "${countText}")`);
        assert.ok(Number(counted[1]) >= 1, `${label} should count the song now playing`);
        assert.equal(Number(counted[1]) + Number(counted[2]), 26, `${label} played and left should add up to the game's 26 songs`);
      }
    });

    await flow6Context.close();

    await runFlow(flowResults, "Flow P1: The host console lays out for a phone, an unfolded foldable and a laptop", async () => {
      const openConsole = async (name, options, { startGame = true } = {}) => {
        const context = await newStaffContext(browser, staffState, options);
        await installAppDataMocks(context, { sessions: [makeLiveSessionFixture("flow-live-phone")] });
        await installSpotifyLiveMocks(context);
        await context.addInitScript((payload) => {
          window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
        }, makeLiveSessionFixture("flow-live-phone"));
        const page = await context.newPage();
        await page.goto(`${BASE_URL}/host/flow-live-phone`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        // Measure once the console has read the game and holds control, not while it is still checking.
        await waitUntilEnabled(page.getByRole("button", { name: "Start Game 1" }), 15_000);
        if (startGame) {
          await page.getByRole("button", { name: "Start Game 1" }).click();
          await page.locator(".hm-list").waitFor({ timeout: 15_000 });
        }
        return { context, page, name };
      };
      const box = async (page, selector) => {
        const b = await page.locator(selector).first().boundingBox();
        assert.ok(b, `${selector} should be on screen`);
        return b;
      };
      const visible = (page, selector) => page.locator(selector).first().isVisible();
      // Top edge of the whole dock: the highest of its three buttons (they may wrap).
      const dockTop = async (page) => {
        const tops = [];
        for (const name of [/Previous Screen|Hide Last Reveal/, /Edit/, /Next|Add Winners|Finish/]) {
          const b = await page.getByRole("button", { name }).last().boundingBox();
          if (b) tops.push(b.y);
        }
        return tops.length ? Math.min(...tops) : null;
      };
      const dockVisible = async (page, label) => {
        const dock = await dockTop(page);
        assert.ok(dock !== null, `${label}: the dock should be visible`);
        const height = page.viewportSize().height;
        assert.ok(dock < height, `${label}: the dock should sit inside the screen`);
      };
      const shot = async (page, name) => {
        // Set E2E_SHOTS to a folder to keep screenshots of each layout for a look.
        if (process.env.E2E_SHOTS) await page.screenshot({ path: resolve(process.env.E2E_SHOTS, `${name}.png`) });
      };
      const noOverflow = async (page, label) => {
        const width = page.viewportSize().width;
        const wide = await page.evaluate((w) => document.documentElement.scrollWidth > w + 1, width);
        assert.equal(wide, false, `${label}: the page should not scroll sideways`);
      };

      // Folded phone: one column, setup and TV preview folded away.
      const phone = await openConsole("phone", {
        viewport: { width: 400, height: 860 },
        hasTouch: true,
        isMobile: true,
      });
      try {
        const now = await box(phone.page, ".hm-now");
        const list = await box(phone.page, ".hm-list");
        const ros = await box(phone.page, ".hm-ros");
        assert.ok(now.y < list.y && list.y < ros.y, "phone: Now Playing, then Playlist, then Run of Show");
        assert.ok(Math.abs(now.x - ros.x) < 2, "phone: one column");
        assert.equal(await visible(phone.page, ".hm-setup"), false, "phone: setup starts folded");
        assert.equal(await visible(phone.page, ".hm-tv"), false, "phone: TV preview starts hidden");
        assert.equal(await visible(phone.page, "[data-testid=on-tv-chip]"), true, "phone: the top bar says what is on the TV");
        assert.equal(await visible(phone.page, ".hm-tvs"), false, "phone: the TV pairing section folds with setup");
        assert.equal(
          await phone.page.evaluate(() => window.matchMedia("(pointer: coarse)").matches),
          true,
          "phone: the emulated device reports a coarse pointer"
        );
        await dockVisible(phone.page, "phone");
        await noOverflow(phone.page, "phone");
        await shot(phone.page, "phone-closed");
        // The controls sit in two groups (status, actions), which have no box of their own.
        for (const h of await phone.page.locator(".host-bar--console .right > * > *").all()) {
          if (await h.isVisible()) {
            const hb = await h.boundingBox();
            assert.ok(hb.height >= 43.5, `phone: top bar control should be at least 44px tall (got ${hb.height})`);
          }
        }
        // Scrolled to the end, the last control is clear of the dock.
        await phone.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        const toggleBox = await box(phone.page, ".hm-toggles");
        const dockEdge = await dockTop(phone.page);
        assert.ok(toggleBox.y + toggleBox.height <= dockEdge, "phone: the setup toggle is not hidden under the dock");
        await phone.page.getByRole("button", { name: "Show setup" }).click();
        assert.equal(await visible(phone.page, ".hm-tvs"), true, "phone: opening setup shows the TV pairing section");
        await shot(phone.page, "phone-setup-open");
        await phone.page.getByRole("button", { name: "Hide setup" }).click();
        await phone.page.evaluate(() => window.scrollTo(0, 0));

        // Same page, same state: unfold to a tablet width without a reload.
        await phone.page.evaluate(() => {
          window.__p1Marker = "still here";
        });
        await phone.page.setViewportSize({ width: 820, height: 1100 });
        await phone.page.waitForFunction(() => document.querySelector(".hm-now")?.getBoundingClientRect().x < document.querySelector(".hm-ros")?.getBoundingClientRect().x - 50);
        assert.equal(
          await phone.page.evaluate(() => window.__p1Marker),
          "still here",
          "unfolding must not reload the console"
        );
        await shot(phone.page, "unfolded-820-default");
        // A folded phone turned on its side is short: back to one column.
        await phone.page.setViewportSize({ width: 860, height: 400 });
        await phone.page.waitForFunction(() => {
          const a = document.querySelector(".hm-now")?.getBoundingClientRect();
          const b = document.querySelector(".hm-ros")?.getBoundingClientRect();
          return a && b && Math.abs(a.x - b.x) < 2;
        }, undefined, { timeout: 5_000 });
        await shot(phone.page, "phone-landscape-860x400");
        await phone.page.getByRole("button", { name: "Start Game 1" }).count();
        assert.equal(await visible(phone.page, ".hm-list"), true, "unfolded: the playlist is still there");
      } finally {
        await phone.context.close();
      }

      for (const [label, viewport] of [
        ["unfolded portrait 820x1100", { width: 820, height: 1100 }],
        ["unfolded landscape 1000x760", { width: 1000, height: 760 }],
      ]) {
        const tablet = await openConsole(label, { viewport, hasTouch: true, isMobile: true });
        try {
          const now = await box(tablet.page, ".hm-now");
          const ros = await box(tablet.page, ".hm-ros");
          const list = await box(tablet.page, ".hm-list");
          assert.ok(now.x < ros.x, `${label}: Now Playing sits left of Run of Show`);
          assert.ok(list.x > now.x, `${label}: the playlist is in the right column`);
          assert.equal(await visible(tablet.page, ".hm-setup"), false, `${label}: setup starts folded`);
          assert.equal(await visible(tablet.page, ".hm-tv"), false, `${label}: TV preview starts hidden`);
          await shot(tablet.page, `tablet-${viewport.width}-default`);
          await tablet.page.getByRole("button", { name: "Show setup" }).click();
          await tablet.page.locator(".hm-setup").waitFor({ state: "visible", timeout: 5_000 });
          assert.ok((await box(tablet.page, ".hm-setup")).x < ros.x, `${label}: setup opens in the left column`);
          // The TV preview can still be opened, and it scales to its frame.
          await tablet.page.getByRole("button", { name: "Show TV preview" }).click();
          await tablet.page.locator(".tv-frame").waitFor({ state: "visible", timeout: 5_000 });
          // The scaler refits to the frame once the preview is shown (it measured 0 while hidden).
          await tablet.page.waitForFunction(() => {
            const frame = document.querySelector(".tv-frame");
            const canvas = document.querySelector(".tv-canvas");
            if (!frame || !canvas) return false;
            const scale = Number(canvas.style.transform.replace(/[^0-9.]/g, ""));
            return Number.isFinite(scale) && Math.abs(scale - frame.clientWidth / 1920) < 0.01;
          }, undefined, { timeout: 5_000 });
          await shot(tablet.page, `tablet-${viewport.width}-setup-and-tv`);
          assert.equal(await visible(tablet.page, ".hm-tvs"), true, `${label}: TV pairing shows with setup`);
          await tablet.page.getByRole("button", { name: "Hide setup" }).click();
          assert.equal(await visible(tablet.page, ".hm-setup"), false, `${label}: setup folds again`);
          assert.equal(await visible(tablet.page, ".hm-tvs"), false, `${label}: TV pairing folds again`);
          // The preview stays open and can still be closed with setup folded.
          assert.equal(await visible(tablet.page, ".hm-tv-toggle"), true, `${label}: Hide TV preview stays reachable`);
          await shot(tablet.page, `tablet-${viewport.width}-closed`);
          await dockVisible(tablet.page, label);
          await noOverflow(tablet.page, label);
        } finally {
          await tablet.context.close();
        }
      }

      // A game with its song list shows it in the right column on every screen, above Run of Show,
      // even before a game is live (the laptop layout hides it off the play screens, as before).
      const withSongs = (id) => ({
        ...makeLiveSessionFixture(id),
        prepData: {
          game1SongsText: makeSongList("ListA", 26),
          game2SongsText: makeSongList("ListB", 26),
          game1Theme: "A",
          game2Theme: "B",
          game1ChallengeSong: "",
          game2ChallengeSong: "",
          cardCount: 10,
        },
      });
      {
        const context = await newStaffContext(browser, staffState, { viewport: { width: 1000, height: 760 }, hasTouch: true, isMobile: true });
        await installAppDataMocks(context, { sessions: [withSongs("flow-live-songs")] });
        await installSpotifyLiveMocks(context);
        await context.addInitScript((payload) => {
          window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
        }, withSongs("flow-live-songs"));
        const page = await context.newPage();
        try {
          await page.goto(`${BASE_URL}/host/flow-live-songs`, { waitUntil: "domcontentloaded" });
          await page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
          await page.locator(".hm-list").waitFor({ state: "visible", timeout: 10_000 });
          assert.equal(await page.locator("[data-play]").first().getAttribute("data-play"), "no", "no game is live yet");
          const list = await box(page, ".hm-list");
          const ros = await box(page, ".hm-ros");
          const now = await box(page, ".hm-now");
          assert.ok(list.x > now.x && Math.abs(list.x - ros.x) < 4, "idle two-column: the song list is in the right column");
          assert.ok(list.y < ros.y, "idle two-column: the song list sits above Run of Show");
          // Before a game starts the list is game 1's Spotify playlist, in Spotify's order.
          await page.waitForFunction(() => document.querySelectorAll(".hm-list .pl li").length === 2, null, { timeout: 10_000 });
          const listAgain = await box(page, ".hm-list");
          const rosAgain = await box(page, ".hm-ros");
          const gap = rosAgain.y - (listAgain.y + listAgain.height);
          assert.ok(gap >= 0 && gap < 40, `Run of Show sits straight under the song list (gap ${Math.round(gap)}px)`);
          assert.equal(await page.locator(".hm-list .pl li.cur").count(), 0, "no song is marked as playing before a game starts");
        } finally {
          await context.close();
        }
        const laptopContext = await newStaffContext(browser, staffState, { viewport: { width: 1440, height: 900 } });
        await installAppDataMocks(laptopContext, { sessions: [withSongs("flow-live-songs")] });
        await installSpotifyLiveMocks(laptopContext);
        await laptopContext.addInitScript((payload) => {
          window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
        }, withSongs("flow-live-songs"));
        const laptopPage = await laptopContext.newPage();
        try {
          await laptopPage.goto(`${BASE_URL}/host/flow-live-songs`, { waitUntil: "domcontentloaded" });
          await laptopPage.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
          assert.equal(await visible(laptopPage, ".hm-list"), false, "laptop: the song list stays hidden off the play screens, as before");
        } finally {
          await laptopContext.close();
        }
      }

      // Before any game is live, the right column starts level with Now Playing:
      // game 1's song list (from Spotify) first, with Run of Show straight under it.
      const idle = await openConsole("idle", { viewport: { width: 1000, height: 760 }, hasTouch: true, isMobile: true }, { startGame: false });
      try {
        const now = await box(idle.page, ".hm-now");
        const side = await box(idle.page, ".hm-side");
        const ros = await box(idle.page, ".hm-ros");
        assert.ok(now.x < side.x && Math.abs(side.y - now.y) < 4, "idle tablet: the right column sits level with Now Playing");
        if (await visible(idle.page, ".hm-list")) {
          const list = await box(idle.page, ".hm-list");
          const gap = ros.y - (list.y + list.height);
          assert.ok(gap >= 0 && gap < 40, `idle tablet: Run of Show sits straight under the song list (gap ${Math.round(gap)}px)`);
        } else {
          assert.ok(Math.abs(ros.y - now.y) < 4, "idle tablet: with no song list, Run of Show sits level with Now Playing");
        }
        await shot(idle.page, "tablet-1000-idle");
      } finally {
        await idle.context.close();
      }

      // The iPhone Duo opened (page sizes measured on Apple's simulator, 15 December 2026). The fold is
      // 475.5px from the page's left edge sideways and from its bottom edge upright, whatever Safari's bars
      // or the phone's own strip (84px, on the right, from a Home Screen icon) take; half the page is wrong.
      const duo = await openConsole("duo", { viewport: { width: 382, height: 580 }, hasTouch: true, isMobile: true });
      try {
        await duo.page.evaluate(() => {
          window.__duoMarker = "still here";
        });
        for (const [width, height] of [[951, 585], [951, 537], [867, 587], [867, 669], [669, 867], [669, 819], [669, 869]]) {
          const label = `Duo ${width}x${height}`;
          await duo.page.setViewportSize({ width, height });
          await duo.page.waitForFunction(() => document.querySelector(".hm-side")?.getBoundingClientRect().width > 0, undefined, { timeout: 5_000 });
          const m = await duo.page.evaluate(() => {
            const r = (s) => document.querySelector(s).getBoundingClientRect();
            const upright = innerWidth < 800;
            const now = r(".hm-now"), side = r(".hm-side"), list = r(".hm-list"), ros = r(".hm-ros");
            const next = [...document.querySelectorAll("button")].find((b) => /Next Screen/.test(b.innerText)).getBoundingClientRect();
            const lists = [...document.querySelectorAll(".hm-side .pl, .hm-side .ros")].map((e) => getComputedStyle(e).overflowY);
            scrollTo(0, document.documentElement.scrollHeight);
            const lastControl = r(".hm-toggles").bottom;
            scrollTo(0, 0);
            return {
              upright,
              fold: upright ? innerHeight - side.top : (now.right + side.left) / 2,
              sideways: document.documentElement.scrollWidth > innerWidth,
              listsSideBySide: Math.abs(list.top - ros.top) < 1 && list.right < ros.left,
              listsScroll: lists,
              listsFixed: getComputedStyle(document.querySelector(".hm-side")).position === "fixed",
              nextBottom: next.bottom,
              lastControl,
            };
          });
          assert.equal(m.fold, 475.5, `${label}: the two halves meet on the fold (got ${m.fold})`);
          assert.equal(m.sideways, false, `${label}: the page should not scroll sideways`);
          assert.ok(m.nextBottom <= height - 34, `${label}: Next Screen sits clear of the home bar (bottom ${m.nextBottom})`);
          if (m.upright) {
            assert.ok(m.listsFixed && m.listsSideBySide, `${label}: the song list and run of show sit side by side below the fold`);
            assert.deepEqual(m.listsScroll, ["auto", "auto"], `${label}: each list scrolls by itself`);
            assert.ok(m.lastControl <= height - 475.5 + 0.5, `${label}: the last control above the fold can be scrolled into view (${m.lastControl})`);
          }
          await shot(duo.page, `duo-${width}x${height}`);
        }
        assert.equal(await duo.page.evaluate(() => window.__duoMarker), "still here", "opening and turning the Duo must not reload the console");
      } finally {
        await duo.context.close();
      }

      // Laptop: exactly the old layout. Preview showing, no setup toggle.
      const laptop = await openConsole("laptop", { viewport: { width: 1440, height: 900 } });
      try {
        assert.equal(await visible(laptop.page, ".hm-tv"), true, "laptop: TV preview is visible");
        assert.equal(await visible(laptop.page, ".hm-toggles"), false, "laptop: no setup toggle");
        assert.equal(await visible(laptop.page, ".hm-setup"), true, "laptop: setup panels always show");
        assert.equal(await visible(laptop.page, "[data-testid=on-tv-chip]"), false, "laptop: no top bar chip");
        const tv = await box(laptop.page, ".hm-tv");
        const ros = await box(laptop.page, ".hm-ros");
        const now = await box(laptop.page, ".hm-now");
        assert.ok(tv.x < now.x && ros.x < now.x, "laptop: preview and run of show left, controls right");
        assert.ok(tv.y < ros.y, "laptop: preview above run of show");
        await noOverflow(laptop.page, "laptop");
      } finally {
        await laptop.context.close();
      }
    });

    // On a break the hold to end the session must wrap onto its own line, never shrink to a sliver
    // (the kit HoldButton has almost no minimum width of its own). Measured at tablet sizes, 15 December 2026.
    await runFlow(flowResults, "Flow P2: The break's hold to end the session keeps its width and its words on a tablet", async () => {
      const context = await newStaffContext(browser, staffState, { viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
      try {
        await installAppDataMocks(context, { sessions: [makeLiveSessionFixture("flow-live-phone")] });
        await installSpotifyLiveMocks(context);
        await context.addInitScript((payload) => {
          window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
        }, makeLiveSessionFixture("flow-live-phone"));
        const page = await context.newPage();
        await page.goto(`${BASE_URL}/host/flow-live-phone`, { waitUntil: "domcontentloaded" });
        await waitUntilEnabled(page.getByRole("button", { name: "Start Game 1" }), 15_000);
        await page.getByRole("button", { name: "Start Game 1" }).click();
        await page.locator(".hm-list").waitFor({ timeout: 15_000 });
        // The break only offers Resume Game once the first song is playing.
        await page.waitForFunction(() => /Live/.test(document.querySelector(".hm-now")?.innerText ?? ""), undefined, { timeout: 15_000 });
        await page.getByRole("button", { name: "Show Break Screen" }).click();
        // The break with Resume Game showing is the tightest row: three buttons.
        await page.getByRole("button", { name: /Resume Game 1/ }).waitFor({ timeout: 10_000 });
        const hold = page.getByRole("button", { name: /Hold to end the session/ });
        for (const [width, height] of [[1024, 768], [1000, 760], [1100, 700], [820, 1100], [768, 1024]]) {
          const label = `${width}x${height}`;
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(150);
          const m = await hold.evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button.querySelector("span"));
            const lines = new Set([...range.getClientRects()].map((q) => Math.round(q.top))).size;
            const rect = button.getBoundingClientRect();
            return { width: rect.width, height: rect.height, textWidth: range.getBoundingClientRect().width, lines };
          });
          assert.ok(m.width >= 170, `${label}: the hold to end should be at least 170px wide (got ${m.width})`);
          assert.ok(m.textWidth <= m.width, `${label}: the hold's words should fit inside it (words ${m.textWidth}, button ${m.width})`);
          assert.ok(m.lines <= 2, `${label}: the hold's words should sit on one or two lines (got ${m.lines})`);
          assert.ok(m.height <= 60, `${label}: the hold should stay a normal height, not tall and thin (got ${m.height})`);
        }
      } finally {
        await context.close();
      }
    });

    // ------------------------------------------------ the phone remote (Peter, 11 December 2026)
    const PHONE = { viewport: { width: 820, height: 1100 }, hasTouch: true, isMobile: true };
    const openRemoteConsole = async (shared, sessionId, options = {}, init = null, setup = null) => {
      const context = await newStaffContext(browser, staffState, options);
      await installAppDataMocks(context, { shared });
      await installSpotifyLiveMocks(context);
      await context.addInitScript((payload) => {
        window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
      }, makeLiveSessionFixture(sessionId));
      if (init) await context.addInitScript(init.fn, init.arg);
      if (setup) await setup(context);
      const page = await context.newPage();
      await page.goto(`${BASE_URL}/host/${sessionId}`, { waitUntil: "domcontentloaded" });
      return { context, page };
    };
    const waitStep = async (page, label, timeout = 20_000) => {
      await page.waitForFunction(
        (wanted) => document.querySelector(".ros-step.live .lbl")?.textContent?.trim() === wanted,
        label,
        { timeout }
      );
    };
    const waitUntil = async (check, message, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      assert.fail(message);
    };

    await runFlow(flowResults, "Flow R1: A phone beside a laptop in control is the remote with no button pressed", async () => {
      const sessionId = "flow-remote-1";
      const shared = makeSharedAppState({ sessions: [makeLiveSessionFixture(sessionId)] });
      const laptop = await openRemoteConsole(shared, sessionId);
      let phone;
      let second;
      try {
        await laptop.page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        await laptop.page.getByText("This laptop is running the show. Keep this window visible.").waitFor({ timeout: 10_000 });
        await waitStep(laptop.page, "Welcome");
        const laptopDevice = shared.control.controllerId;
        assert.ok(laptopDevice, "the laptop holds control");

        // The phone is not signed in to Spotify: that must not show on the remote, which leaves Spotify to the laptop.
        phone = await openRemoteConsole(shared, sessionId, PHONE, null, (context) =>
          context.route((url) => url.pathname === "/api/spotify/live/status", (route) =>
            route.fulfill({ status: 401, contentType: "text/plain", body: "Spotify not connected" })
          )
        );
        await phone.page.getByText("This phone is the remote. The laptop runs the show.").waitFor({ timeout: 20_000 });
        assert.equal(await phone.page.getByText("Spotify Offline").count(), 0, "the remote does not show its own Spotify sign-in state");
        assert.equal(await phone.page.getByRole("button", { name: /Use this phone/i }).count(), 0, "no button to press");
        assert.equal(shared.control.controllerId, laptopDevice, "the phone never takes the lock");

        // Next Screen on the phone moves the laptop's run of show.
        const next = phone.page.getByRole("button", { name: /Next Screen/ });
        await waitUntilEnabled(next, 15_000);
        await next.click();
        assert.equal(await phone.page.getByText("Sent", { exact: true }).count(), 0, "no Sent notice to make the page jump");
        await waitStep(laptop.page, "Running Order");
        // The phone follows the laptop and shows the result.
        await waitStep(phone.page, "Running Order");

        // Award points from the phone: add a team, then a preset.
        await phone.page.getByRole("button", { name: "Award Points" }).click();
        await phone.page.getByPlaceholder("Team name").fill("Quizzards");
        await phone.page.getByRole("button", { name: "Add Team" }).click();
        await phone.page.getByText("Quizzards").first().waitFor({ timeout: 15_000 });
        await phone.page.getByRole("button", { name: "1 Line" }).first().click();
        await waitUntil(
          () => (shared.runtimes.get(sessionId)?.teamScores ?? []).some((t) => t.name === "Quizzards" && t.score === 15),
          "the laptop should have applied the award (15 points) and saved it"
        );
        // The phone shows it after following.
        await phone.page.waitForFunction(() => /15/.test(document.querySelector(".score-team-list")?.textContent ?? ""), undefined, { timeout: 15_000 });
        // The phone says the press landed, without a pop-up.
        await phone.page.getByText("Awarded 1 Line +15 to Quizzards.").waitFor({ timeout: 5_000 });
        // The same award again within two minutes asks first; declining sends nothing.
        const awardsBefore = shared.intentLog.filter((i) => i.action === "award").length;
        let asked = "";
        phone.page.once("dialog", (dialog) => {
          asked = dialog.message();
          void dialog.dismiss();
        });
        await phone.page.getByRole("button", { name: "1 Line" }).first().click();
        await phone.page.getByText("Not awarded again: 1 Line to Quizzards.").waitFor({ timeout: 5_000 });
        assert.match(asked, /already got 1 Line/, "the repeat asks before awarding");
        assert.equal(shared.intentLog.filter((i) => i.action === "award").length, awardsBefore, "a declined repeat sends nothing");
        await phone.page.getByRole("button", { name: "Close" }).click();

        // The setup panels stay read only for the remote.
        await phone.page.getByRole("button", { name: "Show setup" }).click();
        assert.equal(await phone.page.getByPlaceholder(/Paste Spotify track link/).first().isDisabled(), true, "setup stays read only on the remote");
        assert.equal(await phone.page.getByRole("button", { name: /Choose speaker|Speaker:/ }).first().isDisabled(), true, "the speaker stays read only");

        // A plain second laptop beside the laptop in control stays read only and never takes the show.
        second = await openRemoteConsole(shared, sessionId);
        await second.page.getByText("Another device has control").waitFor({ timeout: 20_000 });
        assert.equal(await second.page.getByRole("button", { name: /Next Screen/ }).isDisabled(), true, "a second laptop is read only");
        assert.equal(await second.page.getByText("This phone is the remote").count(), 0);
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        assert.equal(shared.control.controllerId, laptopDevice, "a laptop never takes the show from a laptop");
      } finally {
        await second?.context.close();
        await phone?.context.close();
        await laptop.context.close();
      }
    });

    await runFlow(flowResults, "Flow R1b: A phone that chose to run the show itself stays read only beside a laptop in control", async () => {
      const sessionId = "flow-remote-1b";
      const shared = makeSharedAppState({ sessions: [makeLiveSessionFixture(sessionId)] });
      const laptop = await openRemoteConsole(shared, sessionId);
      let phone;
      try {
        await laptop.page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        phone = await openRemoteConsole(shared, sessionId, PHONE, {
          fn: (id) => window.sessionStorage.setItem(`music-bingo-remote-off:${id}`, "1"),
          arg: sessionId,
        });
        await phone.page.getByText("Another device has control").waitFor({ timeout: 20_000 });
        assert.equal(await phone.page.getByText("This phone is the remote").count(), 0);
        assert.equal(await phone.page.getByRole("button", { name: /Next Screen/ }).isDisabled(), true, "read only without remote mode");
        assert.equal(await phone.page.getByRole("button", { name: "Start Game 1" }).isDisabled(), true);
        assert.equal(await phone.page.getByRole("button", { name: "Award Points" }).isDisabled(), true);
      } finally {
        await phone?.context.close();
        await laptop.context.close();
      }
    });

    await runFlow(flowResults, "Flow R2: A laptop opened beside a phone in control takes the show back, and the phone becomes the remote", async () => {
      const sessionId = "flow-remote-2";
      const shared = makeSharedAppState({ sessions: [makeLiveSessionFixture(sessionId)] });
      const phone = await openRemoteConsole(shared, sessionId, PHONE);
      let laptop;
      try {
        await phone.page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        await waitUntilEnabled(phone.page.getByRole("button", { name: /Next Screen/ }), 15_000);
        const phoneDevice = shared.control.controllerId;
        assert.ok(phoneDevice, "the phone holds control while it is alone");
        assert.equal(await phone.page.getByText("This phone is the remote").count(), 0);

        laptop = await openRemoteConsole(shared, sessionId);
        await laptop.page.getByText("This laptop is running the show. Keep this window visible.").waitFor({ timeout: 25_000 });
        assert.notEqual(shared.control.controllerId, phoneDevice, "the laptop now holds control");
        await phone.page.getByText("This phone is the remote. The laptop runs the show.").waitFor({ timeout: 25_000 });
        // Phone buttons now reach the laptop.
        await phone.page.getByRole("button", { name: /Next Screen/ }).click();
        await waitStep(laptop.page, "Running Order");
        assert.ok(shared.intentLog.some((i) => i.action === "handover"), "the laptop asked for the show back through the queue");
      } finally {
        await laptop?.context.close();
        await phone.context.close();
      }
    });

    await runFlow(flowResults, "Flow R4: A phone reloaded while the laptop is quiet never saves a blank game over the live one", async () => {
      const sessionId = "flow-remote-4";
      const shared = makeSharedAppState({ sessions: [makeLiveSessionFixture(sessionId)], timeScale: 10 });
      const laptop = await openRemoteConsole(shared, sessionId);
      let phone;
      try {
        await laptop.page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        await laptop.page.getByRole("button", { name: "Award Points" }).click();
        await laptop.page.getByPlaceholder("Team name").fill("Five Shaggers");
        await laptop.page.getByRole("button", { name: "Add Team" }).click();
        await laptop.page.getByRole("button", { name: "KaraFun 1st" }).first().click();
        await waitUntil(
          () => (shared.runtimes.get(sessionId)?.teamScores ?? []).some((t) => t.name === "Five Shaggers" && t.score === 30),
          "the laptop saved the team and its points"
        );
        const laptopDevice = shared.control.controllerId;

        // The laptop goes quiet without letting go. The phone reloads, and
        // its first read of the game fails (the reset of 11 December 2026).
        shared.control.dropRelease = true;
        await laptop.context.close();
        // Quiet for longer than the 30-second takeover (3 seconds at this time
        // scale) before the phone reloads, so it takes control the moment it opens.
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        const phoneSaves = [];
        phone = await openRemoteConsole(shared, sessionId, PHONE, null, async (context) => {
          let failed = false;
          await context.route((url) => /^\/api\/sessions\/[^/]+\/runtime$/.test(url.pathname), async (route) => {
            if (failed) return route.fallback();
            failed = true;
            // A slow failure, as on a phone's mobile data: it lands after the phone has taken control.
            await new Promise((resolve) => setTimeout(resolve, 2_000));
            return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Down" }) });
          });
          context.on("request", (request) => {
            if (/\/commands$/.test(new URL(request.url()).pathname)) phoneSaves.push(request.postDataJSON()?.runtime);
          });
        });
        await waitUntil(() => shared.control.controllerId && shared.control.controllerId !== laptopDevice, "the phone takes over from the quiet laptop", 30_000);
        // Long enough for the 5-second save retry to have run.
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        for (const runtime of phoneSaves) {
          assert.ok(
            (runtime?.teamScores ?? []).some((t) => t.name === "Five Shaggers" && t.score === 30),
            "every save from the phone keeps the team and its points"
          );
        }
        const teams = shared.runtimes.get(sessionId)?.teamScores ?? [];
        assert.ok(teams.some((t) => t.name === "Five Shaggers" && t.score === 30), "the team and its points survive");
      } finally {
        await phone?.context.close();
        await laptop.context.close().catch(() => {});
      }
    });

    await runFlow(flowResults, "Flow R4b: A phone that takes over never sends an old save it queued earlier", async () => {
      const sessionId = "flow-remote-4b";
      const shared = makeSharedAppState({ sessions: [makeLiveSessionFixture(sessionId)], timeScale: 10 });
      const laptop = await openRemoteConsole(shared, sessionId);
      let phone;
      try {
        await laptop.page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        await laptop.page.getByRole("button", { name: "Award Points" }).click();
        await laptop.page.getByPlaceholder("Team name").fill("Five Shaggers");
        await laptop.page.getByRole("button", { name: "Add Team" }).click();
        await laptop.page.getByRole("button", { name: "KaraFun 1st" }).first().click();
        await waitUntil(
          () => (shared.runtimes.get(sessionId)?.teamScores ?? []).some((t) => t.name === "Five Shaggers" && t.score === 30),
          "the laptop saved the team and its points"
        );
        const laptopDevice = shared.control.controllerId;
        shared.control.dropRelease = true;
        await laptop.context.close();
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        const phoneSaves = [];
        // The phone still holds a blank save from earlier that never reached the server.
        phone = await openRemoteConsole(shared, sessionId, PHONE, {
          fn: ([id]) => {
            window.localStorage.setItem(
              `music-bingo-runtime-sync-queue:${id}`,
              JSON.stringify({ version: "music-bingo-live-runtime-v1", sessionId: id, mode: "idle", activeGameNumber: null, spotifyControlAvailable: true, currentTrack: null, playedTracks: [], teamScores: [], scoreToast: null, updatedAtMs: 1 })
            );
          },
          arg: [sessionId],
        }, async (context) => {
          context.on("request", (request) => {
            if (/\/commands$/.test(new URL(request.url()).pathname)) phoneSaves.push(request.postDataJSON()?.runtime);
          });
        });
        await waitUntil(() => shared.control.controllerId && shared.control.controllerId !== laptopDevice, "the phone takes over from the quiet laptop", 30_000);
        // Long enough for the 5-second save retry to have run.
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        assert.ok(phoneSaves.length > 0, "the phone saved after taking over");
        for (const runtime of phoneSaves) {
          assert.ok(
            (runtime?.teamScores ?? []).some((t) => t.name === "Five Shaggers" && t.score === 30),
            "no save from the phone puts the old blank game over the live one"
          );
        }
      } finally {
        await phone?.context.close();
        await laptop.context.close().catch(() => {});
      }
    });

    await runFlow(flowResults, "Flow R3: A silent laptop is replaced by the phone, which then runs the show", async () => {
      const sessionId = "flow-remote-3";
      // The stand-in reports ten times the real silence, so 30 seconds is 3.
      const shared = makeSharedAppState({ sessions: [makeLiveSessionFixture(sessionId)], timeScale: 10 });
      const laptop = await openRemoteConsole(shared, sessionId);
      let phone;
      try {
        await laptop.page.getByRole("button", { name: "Start Game 1" }).waitFor({ timeout: 15_000 });
        const laptopDevice = shared.control.controllerId;
        phone = await openRemoteConsole(shared, sessionId, PHONE);
        await phone.page.getByText("This phone is the remote. The laptop runs the show.").waitFor({ timeout: 20_000 });

        // The laptop vanishes without letting go (a dropped connection).
        shared.control.dropRelease = true;
        await laptop.context.close();
        await phone.page.getByText("The laptop stopped answering, so this phone is running the show.").waitFor({ timeout: 40_000 });
        assert.notEqual(shared.control.controllerId, laptopDevice, "the phone now holds control");
        await waitStep(phone.page, "Welcome");
        const next = phone.page.getByRole("button", { name: /Next Screen/ });
        await waitUntilEnabled(next, 15_000);
        await next.click();
        await waitStep(phone.page, "Running Order");
      } finally {
        await phone?.context.close();
        await laptop.context.close().catch(() => {});
      }
    });

    const flow7Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow7Context, { sessions: [makeLiveSessionFixture("flow-live-fallback")] });
    await installSpotifyLiveMocks(flow7Context, { canControlPlayback: false });
    await flow7Context.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, makeLiveSessionFixture("flow-live-fallback"));
    const flow7HostPage = await flow7Context.newPage();
    const flow7DisplayPage = await flow7Context.newPage();

    await runFlow(flowResults, "Flow 8: Live fallback warning appears when Spotify control is unavailable", async () => {
      await flow7HostPage.goto(`${BASE_URL}/host/flow-live-fallback`, { waitUntil: "domcontentloaded" });
      await flow7HostPage.getByRole("button", { name: "Start Game 1" }).click();
      await flow7HostPage.locator("text=Manual host control mode").first().waitFor({ timeout: 15_000 });

      // The audience TV intentionally does NOT show the manual-mode chip — that
      // operational warning lives on the host controller (asserted above). Verify
      // the display still renders correctly while Spotify control is unavailable.
      await flow7DisplayPage.goto(`${BASE_URL}/display/flow-live-fallback`, { waitUntil: "domcontentloaded" });
      await flow7DisplayPage.locator(".anchor-stage").waitFor({ timeout: 10_000 });
    });

    await flow7Context.close();

    // Spec M-9, S4.2: End Session and Reset to Lobby need a full hold.
    const flowHoldContext = await newStaffContext(browser, staffState);
    const holdMocks = await installAppDataMocks(flowHoldContext, { sessions: [makeLiveSessionFixture("flow-live-hold")] });
    await installSpotifyLiveMocks(flowHoldContext, { canControlPlayback: true });
    await flowHoldContext.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, makeLiveSessionFixture("flow-live-hold"));
    const flowHoldPage = await flowHoldContext.newPage();

    await runFlow(flowResults, "Flow 16: End Session and Reset to Lobby need a full hold", async () => {
      await flowHoldPage.goto(`${BASE_URL}/host/flow-live-hold`, { waitUntil: "domcontentloaded" });
      const start = flowHoldPage.getByRole("button", { name: "Start Game 1" });
      await waitUntilEnabled(start, 15_000);
      await start.click();
      const endHold = flowHoldPage.getByRole("button", { name: /Hold to end the session/ });
      await endHold.waitFor({ timeout: 15_000 });

      // A tap does nothing.
      await endHold.click();
      await flowHoldPage.waitForTimeout(1_500);
      assert.notEqual(holdMocks.runtimes.get("flow-live-hold")?.mode, "ended", "a tap must not end the session");
      assert.equal(await flowHoldPage.getByRole("button", { name: /Hold to reset to the lobby/ }).count(), 0);

      // A full hold ends it, and the footer offers the reset hold instead.
      const box = await endHold.boundingBox();
      assert.ok(box, "the End Session hold should be on screen");
      await flowHoldPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await flowHoldPage.mouse.down();
      await flowHoldPage.waitForTimeout(1_800);
      await flowHoldPage.mouse.up();
      await flowHoldPage.getByRole("button", { name: /Hold to reset to the lobby/ }).waitFor({ timeout: 10_000 });
      const deadline = Date.now() + 10_000;
      while (holdMocks.runtimes.get("flow-live-hold")?.mode !== "ended" && Date.now() < deadline) {
        await flowHoldPage.waitForTimeout(200);
      }
      assert.equal(holdMocks.runtimes.get("flow-live-hold")?.mode, "ended", "the held End Session should be saved");
    });

    await flowHoldContext.close();

    // Spec M-9: a save that did not land is shown to the host, never silent.
    const flowSaveContext = await newStaffContext(browser, staffState);
    const saveMocks = await installAppDataMocks(flowSaveContext, { sessions: [makeLiveSessionFixture("flow-live-save")] });
    await installSpotifyLiveMocks(flowSaveContext, { canControlPlayback: true });
    await flowSaveContext.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, makeLiveSessionFixture("flow-live-save"));
    const flowSavePage = await flowSaveContext.newPage();

    await runFlow(flowResults, "Flow 17: A failed or refused host save is shown to the host", async () => {
      await flowSavePage.goto(`${BASE_URL}/host/flow-live-save`, { waitUntil: "domcontentloaded" });
      const start = flowSavePage.getByRole("button", { name: "Start Game 1" });
      await waitUntilEnabled(start, 15_000);

      saveMocks.saveFailure.next = () => ({ status: 500, body: { error: "Database unavailable." } });
      await start.click();
      await flowSavePage.getByText("Not saved yet: retrying").waitFor({ timeout: 10_000 });

      saveMocks.saveFailure.next = () => ({ status: 409, body: { ok: false, reason: "not_controller", secondsSinceSeen: 2 } });
      await flowSavePage.getByText("Not saved: another device has control").waitFor({ timeout: 15_000 });
      saveMocks.saveFailure.next = null;
    });

    await flowSaveContext.close();

    const flow10Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow10Context, { sessions: [makeLiveSessionFixture("flow-live-refusals")] });
    const spotifyFlow10 = await installSpotifyLiveMocks(flow10Context, { canControlPlayback: true });
    await flow10Context.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, makeLiveSessionFixture("flow-live-refusals"));
    const flow10HostPage = await flow10Context.newPage();

    await runFlow(flowResults, "Flow 10: Host sees plain warnings when Spotify refuses or stays silent", async () => {
      const silentWarning = 'Spotify accepted that, but nothing is playing on "Mock Laptop" yet.';
      const refusedSkip = 'Nothing is loaded in Spotify on "Mock Laptop", so there is nothing to skip.';

      await flow10HostPage.goto(`${BASE_URL}/host/flow-live-refusals`, { waitUntil: "domcontentloaded" });
      const playWelcome = flow10HostPage.getByRole("button", { name: /Play Welcome Intro/ });
      await playWelcome.waitFor({ timeout: 15_000 });

      // 16 October 2026: Spotify accepted the welcome song and nothing played.
      spotifyFlow10.commandOverride = (payload) =>
        payload.action === "play_track" ? { status: 200, body: { ok: true, hostWarning: silentWarning } } : null;
      await playWelcome.click();
      await flow10HostPage.getByText(silentWarning).waitFor({ timeout: 10_000 });

      // The warning clears itself once Spotify reports music playing.
      spotifyFlow10.commandOverride = null;
      spotifyFlow10.isPlaying = true;
      await flow10HostPage.getByText(silentWarning).waitFor({ state: "detached", timeout: 10_000 });

      // A refused skip shows the explanation, not "control unavailable".
      spotifyFlow10.commandOverride = (payload) =>
        payload.action === "next"
          ? { status: 409, body: { ok: false, error: { code: "RESTRICTED", message: refusedSkip } } }
          : null;
      await flow10HostPage.getByTitle("Next", { exact: true }).click();
      await flow10HostPage.getByText(refusedSkip).waitFor({ timeout: 10_000 });
      assert.equal(await flow10HostPage.getByText(/playback control unavailable/i).count(), 0);

      // Restart on the welcome screen replays the welcome song as a single
      // track instead of looking for it inside a game playlist.
      spotifyFlow10.commandOverride = null;
      const commandsBefore = spotifyFlow10.commands.length;
      await flow10HostPage.getByRole("button", { name: "Restart", exact: true }).click();
      const restartDeadline = Date.now() + 10_000;
      while (spotifyFlow10.commands.length <= commandsBefore && Date.now() < restartDeadline) {
        await sleep(100);
      }
      assert.deepEqual(spotifyFlow10.commands.at(-1), { action: "play_track", trackId: "2LScqpywMqGcnum6nNaxXX" });
    });

    await flow10Context.close();

    const flowSpeakerContext = await newStaffContext(browser, staffState);
    await installAppDataMocks(flowSpeakerContext, { sessions: [makeLiveSessionFixture("flow-live-speaker")] });
    const spotifySpeaker = await installSpotifyLiveMocks(flowSpeakerContext, { canControlPlayback: true });
    spotifySpeaker.devices = [
      { id: "phone", name: "Peter's phone", type: "Smartphone", isActive: false, isRestricted: false },
      { id: "laptop", name: "Cupboard laptop", type: "Computer", isActive: false, isRestricted: false },
    ];
    await flowSpeakerContext.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, makeLiveSessionFixture("flow-live-speaker"));
    const flowSpeakerPage = await flowSpeakerContext.newPage();

    await runFlow(flowResults, "Flow 10b: Host pins a speaker, is warned about the wrong one, and returns from Spotify sign-in", async () => {
      // 3. Back from a full-page Spotify sign-in: the parameter is stripped and the notice shows.
      await flowSpeakerPage.goto(`${BASE_URL}/host/flow-live-speaker?spotify=connected`, { waitUntil: "domcontentloaded" });
      await flowSpeakerPage.getByText("Spotify connected.").waitFor({ timeout: 15_000 });
      await flowSpeakerPage.waitForFunction(() => !window.location.href.includes("spotify="), null, { timeout: 10_000 });
      assert.ok(!flowSpeakerPage.url().includes("spotify="), `address bar still has spotify=: ${flowSpeakerPage.url()}`);

      // 1. Pick the laptop in the speaker picker.
      const chooseSpeaker = flowSpeakerPage.getByRole("button", { name: "Choose speaker", exact: true });
      await chooseSpeaker.waitFor({ timeout: 15_000 });
      await waitUntilEnabled(chooseSpeaker);
      await chooseSpeaker.click();
      const dialog = flowSpeakerPage.getByRole("dialog", { name: "Choose speaker" });
      await dialog.getByText("Cupboard laptop").waitFor({ timeout: 10_000 });
      await dialog
        .locator(".score-team-row", { hasText: "Cupboard laptop" })
        .getByRole("button", { name: "Use this speaker" })
        .click();
      await flowSpeakerPage.getByRole("button", { name: "Speaker: Cupboard laptop", exact: true }).waitFor({ timeout: 10_000 });

      // The next console command carries the pinned device.
      const playWelcome = flowSpeakerPage.getByRole("button", { name: /Play Welcome Intro/ });
      await playWelcome.waitFor({ timeout: 15_000 });
      const before = spotifySpeaker.commands.length;
      await playWelcome.click();
      const deadline = Date.now() + 10_000;
      while (spotifySpeaker.commands.length <= before && Date.now() < deadline) await sleep(100);
      assert.ok(spotifySpeaker.commands.length > before, "no command was sent");
      assert.equal(spotifySpeaker.commands.at(-1).deviceId, "laptop");

      // 2. Spotify reports another speaker: the banner names it and the button resumes on the pinned one.
      spotifySpeaker.activeDeviceOverride = {
        id: "phone",
        name: "Peter's phone",
        type: "Smartphone",
        isActive: true,
        isRestricted: false,
      };
      await flowSpeakerPage
        .getByText("Music is playing on Peter's phone, not Cupboard laptop.")
        .waitFor({ timeout: 15_000 });
      const beforeResume = spotifySpeaker.commands.length;
      await flowSpeakerPage.getByRole("button", { name: "Play on Cupboard laptop", exact: true }).click();
      const resumeDeadline = Date.now() + 10_000;
      while (spotifySpeaker.commands.length <= beforeResume && Date.now() < resumeDeadline) await sleep(100);
      const resumeCommand = spotifySpeaker.commands.at(-1);
      assert.equal(resumeCommand.action, "resume");
      assert.equal(resumeCommand.deviceId, "laptop");
    });

    await flowSpeakerContext.close();

    // WebKit has no clipboard permissions to grant; the flow pastes through the page instead.
    const flow11Context = await newStaffContext(
      browser,
      staffState,
      process.env.E2E_BROWSER === "webkit" ? {} : { permissions: ["clipboard-read", "clipboard-write"] }
    );
    await installAppDataMocks(flow11Context);
    await installSpotifyMocks(flow11Context, { initialConnected: false });
    const flow11Page = await flow11Context.newPage();

    await runFlow(flowResults, "Flow 11: Pasting an intro song link stores it once", async () => {
      const introUrl = "https://open.spotify.com/track/2sB26pWHOIscSdBP4sBMBN?si=43f9071c2ede487d";
      await openPrep(flow11Page);
      await flow11Page.getByRole("button", { name: /Next: Game 1/i }).click();
      await flow11Page.getByRole("heading", { name: /Game 1/i }).waitFor();

      const introInput = flow11Page.getByPlaceholder("Paste Spotify track URL…");
      await introInput.click();
      await flow11Page.evaluate((text) => navigator.clipboard.writeText(text), introUrl);
      await flow11Page.keyboard.press("ControlOrMeta+V");
      await sleep(200);
      assert.equal(await introInput.inputValue(), introUrl, "A pasted intro link should appear once, not doubled");
    });

    await flow11Context.close();

    const flow12Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow12Context);
    await installSpotifyMocks(flow12Context, { initialConnected: false });
    const flow12Page = await flow12Context.newPage();

    await runFlow(flowResults, "Flow 12: Prep warns when the break playlist is made by Spotify", async () => {
      const warning = flow12Page.getByText("This playlist is made by Spotify.");
      await openPrep(flow12Page);
      const breakInput = flow12Page.getByPlaceholder("https://open.spotify.com/playlist/...");

      await breakInput.fill("https://open.spotify.com/playlist/37i9dQZF1DX2GKumqRIZ7g?si=822166ce9fc44b5e");
      await warning.waitFor({ timeout: 5_000 });

      await breakInput.fill("https://open.spotify.com/playlist/5xlpL99DNK4YeFOpiD5P59");
      await warning.waitFor({ state: "detached", timeout: 5_000 });
    });

    await flow12Context.close();

    const preShowSession = {
      ...makeLiveSessionFixture("flow-live-preshow"),
      breakPlaylistId: "https://open.spotify.com/playlist/flowbreakmix",
    };
    const flow13Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow13Context, { sessions: [preShowSession] });
    const spotifyFlow13 = await installSpotifyLiveMocks(flow13Context, { canControlPlayback: true });
    await flow13Context.addInitScript((payload) => {
      window.localStorage.setItem("music-bingo-live-sessions-v1", JSON.stringify([payload]));
    }, preShowSession);
    const flow13HostPage = await flow13Context.newPage();

    await runFlow(flowResults, "Flow 13: Pre-show music starts only from its button and gives way to the welcome song", async () => {
      const waitForLast = async (action, message) => {
        const deadline = Date.now() + 10_000;
        while (spotifyFlow13.commands.at(-1)?.action !== action && Date.now() < deadline) {
          await sleep(100);
        }
        assert.equal(spotifyFlow13.commands.at(-1)?.action, action, message);
      };

      await flow13HostPage.goto(`${BASE_URL}/host/flow-live-preshow`, { waitUntil: "domcontentloaded" });
      const playWelcome = flow13HostPage.getByRole("button", { name: /Play Welcome Intro/ });
      const preShow = flow13HostPage.getByRole("button", { name: /Pre-Show Music/ });
      await playWelcome.waitFor({ timeout: 15_000 });
      await preShow.waitFor({ timeout: 15_000 });

      // The owner starts the music: nothing plays by itself on load.
      await sleep(4_000);
      assert.equal(
        spotifyFlow13.commands.filter((c) => c.action === "play_break").length,
        0,
        "Opening the host page must not start the break music by itself"
      );

      await preShow.click();
      await waitForLast("play_break", "Pre-Show Music starts the break playlist");
      assert.equal(spotifyFlow13.commands.at(-1)?.playlistId, preShowSession.breakPlaylistId);
      await flow13HostPage.getByText(/Pre-show music/).first().waitFor({ timeout: 5_000 });

      await playWelcome.click();
      await waitForLast("play_track", "Play Welcome Intro replaces the pre-show music");

      // And back again whenever the host wants.
      await preShow.click();
      await waitForLast("play_break", "Pre-Show Music goes back to the break playlist");
    });

    await flow13Context.close();

    const flow14Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow14Context);
    const spotifyFlow14 = await installSpotifyMocks(flow14Context, { initialConnected: false });
    await flow14Context.route("**/api/spotify/track/*", async (route) => {
      const trackId = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1) ?? "");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({ trackId, title: "Flow Intro Song", artist: "Flow Intro Artist" }),
      });
    });
    const flow14Page = await flow14Context.newPage();

    await runFlow(flowResults, "Flow 14: Playlists stay attached after an intro lookup, a reload and when editing", async () => {
      const saveButton = flow14Page.getByRole("button", { name: "Save Live Session" });
      const playlistLinks = flow14Page.locator('a[href^="https://open.spotify.com/playlist/"]');

      await openPrep(flow14Page);
      await flow14Page.getByRole("button", { name: /Next: Game 1/i }).click();
      await flow14Page.getByRole("heading", { name: /Game 1/i }).waitFor();
      await fillCurrentGameStep(flow14Page, songListA);
      // Typed while Spotify is disconnected, so the link is only looked up when
      // Create is pressed: the 16 October path that discarded the new playlists.
      await flow14Page.getByPlaceholder("Paste Spotify track URL…").fill("https://open.spotify.com/track/2sB26pWHOIscSdBP4sBMBN");
      await waitUntilEnabled(flow14Page.getByRole("button", { name: /Next: Game 2/i }));
      await flow14Page.getByRole("button", { name: /Next: Game 2/i }).click();
      await flow14Page.getByRole("heading", { name: /Game 2/i }).waitFor();
      await fillCurrentGameStep(flow14Page, songListB);
      await waitUntilEnabled(flow14Page.getByRole("button", { name: /Next: Generate/i }));
      await flow14Page.getByRole("button", { name: /Next: Generate/i }).click();
      await flow14Page.getByRole("heading", { name: /Generate/i }).waitFor();

      await flow14Page.getByRole("button", { name: "Connect Spotify" }).click();
      await flow14Page.getByRole("button", { name: "Disconnect" }).waitFor({ timeout: 10_000 });
      const createButton = flow14Page.getByRole("button", { name: "Create Spotify Playlists" });
      await waitUntilEnabled(createButton);
      await createButton.click();
      await playlistLinks.first().waitFor({ timeout: 10_000 });
      await sleep(500);
      assert.equal(spotifyFlow14.createCalls, 1, "Playlists should be created once");
      assert.equal(await playlistLinks.count(), 2, "Both playlists should stay listed after the intro lookup");
      assert.equal(await saveButton.isDisabled(), false, "Save should unlock once both playlists exist");

      // Leaving or refreshing the page must not throw the playlists away.
      await sleep(700);
      await flow14Page.reload({ waitUntil: "networkidle" });
      await flow14Page.getByText(/Restored your unsaved prep draft/i).waitFor({ timeout: 10_000 });
      await flow14Page.getByRole("heading", { name: /Generate/i }).waitFor();
      await waitUntilEnabled(saveButton);
      assert.equal(await playlistLinks.count(), 2, "Both playlists should come back after a reload");

      const [saveRequest] = await Promise.all([
        flow14Page.waitForRequest((req) => new URL(req.url()).pathname === "/api/sessions" && req.method() === "PUT"),
        saveButton.click(),
      ]);
      const saved = saveRequest.postDataJSON();
      assert.deepEqual(saved.games.map((game) => game.playlistId), ["mock-game-1", "mock-game-2"]);
      await flow14Page.getByText(/Saved live session/).waitFor({ timeout: 10_000 });

      // Editing the saved game brings its playlists back, so it can be saved again.
      await flow14Page.goto(`${BASE_URL}/prep?session=${encodeURIComponent(saved.id)}`, { waitUntil: "networkidle" });
      await flow14Page.getByRole("heading", { name: "Event Setup" }).waitFor();
      await waitUntilEnabled(flow14Page.getByRole("button", { name: /Next: Game 1/i }));
      await flow14Page.getByRole("button", { name: /Next: Game 1/i }).click();
      await waitUntilEnabled(flow14Page.getByRole("button", { name: /Next: Game 2/i }));
      await flow14Page.getByRole("button", { name: /Next: Game 2/i }).click();
      await waitUntilEnabled(flow14Page.getByRole("button", { name: /Next: Generate/i }));
      await flow14Page.getByRole("button", { name: /Next: Generate/i }).click();
      await flow14Page.getByRole("heading", { name: /Generate/i }).waitFor();
      await waitUntilEnabled(saveButton);
      assert.equal(await playlistLinks.count(), 2, "A saved game's playlists should load when editing it");
      assert.equal(spotifyFlow14.createCalls, 1, "Editing a saved game must not need new playlists");

      // Changing the songs still discards playlists built from the old list.
      await flow14Page.getByRole("button", { name: /Back/ }).click();
      await flow14Page.getByRole("heading", { name: /Game 2/i }).waitFor();
      await flow14Page.locator("textarea").fill(`${songListB}\nFlowB Artist 27 - FlowB Song 27`);
      await flow14Page.locator("text=27 songs").first().waitFor();
      await flow14Page.getByRole("button", { name: /Next: Generate/i }).click();
      await flow14Page.getByRole("heading", { name: /Generate/i }).waitFor();
      await createButton.waitFor({ timeout: 10_000 });
      assert.equal(await saveButton.isDisabled(), true, "Save should lock again once the songs change");
    });

    await flow14Context.close();

    const flow15Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow15Context);
    await installSpotifyMocks(flow15Context, { initialConnected: true });
    // Registered after installSpotifyMocks, so it takes precedence: game 1 has
    // two unmatched songs, game 2's playlist comes back without a link.
    await flow15Context.route("**/api/spotify/create-playlist", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({
          playlists: [
            {
              gameNumber: 1,
              theme: "General 70's to 2010's",
              playlistId: "mock-game-1",
              playlistName: "Music Bingo Game 1",
              playlistUrl: "https://open.spotify.com/playlist/mock-game-1",
              totalSongs: 26,
              addedCount: 24,
              notFoundCount: 2,
              notFound: [
                { artist: "FlowA Artist 25", title: "FlowA Song 25" },
                { artist: "FlowA Artist 26", title: "FlowA Song 26" },
              ],
            },
            {
              gameNumber: 2,
              theme: "General 70's to 2010's",
              playlistId: "mock-game-2",
              playlistName: "Music Bingo Game 2",
              playlistUrl: null,
              totalSongs: 26,
              addedCount: 26,
              notFoundCount: 0,
              notFound: [],
            },
          ],
        }),
      });
    });
    const resolveCalls = [];
    await flow15Context.route("**/api/spotify/playlist/*/resolve-missing", async (route) => {
      const { resolutions } = route.request().postDataJSON();
      resolveCalls.push(...resolutions);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Cache-Control": "no-store" },
        body: JSON.stringify({
          resolved: resolutions.map(({ artist, title }) => ({ artist, title, trackId: "flowresolved1" })),
          failed: [],
        }),
      });
    });
    const flow15Page = await flow15Context.newPage();

    await runFlow(flowResults, "Flow 15: Unmatched songs and link-less playlists survive a reload", async () => {
      const saveButton = flow15Page.getByRole("button", { name: "Save Live Session" });
      const missingRow = (n) => flow15Page.locator(".nf-row", { hasText: `FlowA Artist ${n} – FlowA Song ${n}` });

      await fillPrepWizardToGenerate(flow15Page, songListA, songListB);
      const createButton = flow15Page.getByRole("button", { name: "Create Spotify Playlists" });
      await waitUntilEnabled(createButton);
      await createButton.click();
      await flow15Page.getByText(/2 song\(s\) not found/).waitFor({ timeout: 10_000 });
      await flow15Page.getByText("Game 2: ✓ 26/26 tracks").waitFor();
      assert.equal(await saveButton.isDisabled(), false, "Save should unlock even when one playlist has no link");
      assert.equal(
        await flow15Page.getByRole("button", { name: "Generate Event Pack" }).isDisabled(),
        false,
        "A playlist without a link still counts as made"
      );

      await flow15Page.getByLabel("Spotify link for FlowA Artist 25 – FlowA Song 25").fill("https://open.spotify.com/track/flowresolved1");
      await missingRow(25).getByRole("button", { name: "Resolve" }).click();
      await missingRow(25).getByText("✓ Matched").waitFor({ timeout: 10_000 });
      assert.equal(resolveCalls.length, 1, "Resolve should add the song once");

      await sleep(700);
      await flow15Page.reload({ waitUntil: "networkidle" });
      await flow15Page.getByText(/Restored your unsaved prep draft/i).waitFor({ timeout: 10_000 });
      // The song still missing comes back with its Resolve box; the one already
      // added does not, so it cannot be added a second time.
      await flow15Page.getByText(/1 song\(s\) not found/).waitFor({ timeout: 10_000 });
      assert.equal(await missingRow(26).count(), 1, "The unresolved song should still be listed after a reload");
      assert.equal(await missingRow(25).count(), 0, "A resolved song must not be offered again after a reload");
      await flow15Page.getByText("Game 2: ✓ 26/26 tracks").waitFor();
      await waitUntilEnabled(saveButton);
    });

    await flow15Context.close();

    const flow9Context = await newStaffContext(browser, staffState);
    await installAppDataMocks(flow9Context);
    await installSpotifyMocks(flow9Context, { initialConnected: false });
    const flow9Page = await flow9Context.newPage();

    await runFlow(flowResults, "Flow 9: Prep draft survives a reload and can be discarded", async () => {
      await openPrep(flow9Page);
      await flow9Page.getByRole("button", { name: /Next: Game 1/i }).click();
      await flow9Page.getByRole("heading", { name: /Game 1/i }).waitFor();
      await fillCurrentGameStep(flow9Page, songListA);

      // The draft autosave is debounced (400ms); give it a moment to hit localStorage.
      await sleep(700);

      await flow9Page.reload({ waitUntil: "networkidle" });
      await flow9Page.getByText(/Restored your unsaved prep draft/i).waitFor({ timeout: 10_000 });
      await flow9Page.getByRole("heading", { name: /Game 1/i }).waitFor();
      const restoredSongs = await flow9Page.locator("textarea").inputValue();
      assert.ok(restoredSongs.includes("FlowA Artist 1"), "Restored draft should contain the typed songs");
      await flow9Page.locator("text=26 songs").first().waitFor();

      await flow9Page.getByRole("button", { name: "Discard draft" }).click();
      await flow9Page.getByRole("heading", { name: "Event Setup" }).waitFor();

      await flow9Page.reload({ waitUntil: "networkidle" });
      await flow9Page.getByRole("heading", { name: "Event Setup" }).waitFor();
      const noticeCount = await flow9Page.getByText(/Restored your unsaved prep draft/i).count();
      assert.equal(noticeCount, 0, "Discarded draft should not be restored after reload");
    });

    await flow9Context.close();

    await runFlow(flowResults, "Flow A4: An account with no role is held on the waiting screen", async () => {
      supabase.state.role = "pending";
      try {
        await authPage.goto(`${BASE_URL}/host`, { waitUntil: "domcontentloaded" });
        await authPage.waitForURL((url) => url.pathname === "/pending", { timeout: 30_000 });
        const res = await authPage.request.get(`${BASE_URL}/api/sessions`);
        assert.equal(res.status(), 403, "a pending account should be refused by the API");
      } finally {
        supabase.state.role = "host";
      }
    });

    await runFlow(flowResults, "Flow A5: Sign out ends the session", async () => {
      await authPage.goto(`${BASE_URL}/account`, { waitUntil: "networkidle" });
      await authPage.getByRole("button", { name: "Sign out" }).first().click();
      await authPage.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
      await authPage.goto(`${BASE_URL}/host`, { waitUntil: "domcontentloaded" });
      await authPage.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
    });

    await runFlow(flowResults, "Flow A6: Nothing called a Supabase endpoint the flows do not expect", async () => {
      assert.deepEqual(supabase.state.unexpected, []);
    });

    await authContext.close();
  } finally {
    if (browser) await browser.close();
    await stopAppServer(server);
    supabase.server.closeAllConnections();
    await new Promise((done) => supabase.server.close(() => done()));
  }

  await writeFile(
    resolve(OUTPUT_DIR, "e2e-flow-results.json"),
    JSON.stringify({ baseUrl: BASE_URL, flows: flowResults }, null, 2),
    "utf8"
  );

  const failures = flowResults.filter((flow) => !flow.ok);
  if (failures.length) {
    process.stderr.write(`\n${failures.length} flow(s) failed.\n`);
    process.exit(1);
  }

  process.stdout.write(`\nAll ${flowResults.length} flow(s) passed.\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
