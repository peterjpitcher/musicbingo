// The browser's half of reporting, run in node with the few globals it touches stood in for: no window is
// needed, and nothing here can reach a network (browser-client is mocked, and the real fetch is replaced).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { send, settings } = vi.hoisted(() => ({
  send: vi.fn(),
  settings: { enabled: true },
}));
vi.mock('./browser-client', () => ({ send }));
vi.mock('./settings', () => ({ getSentrySettings: () => settings }));

import { reportBrowserError, resetBrowserReportingForTests, startBrowserReporting } from './browser';

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

type Listener = (event: unknown) => void;
let listeners: Map<string, Listener[]>;
let online = true;

beforeEach(() => {
  settings.enabled = true;
  online = true;
  listeners = new Map();
  resetBrowserReportingForTests();
  vi.stubGlobal('addEventListener', vi.fn((name: string, listener: Listener) => {
    listeners.set(name, [...(listeners.get(name) ?? []), listener]);
  }));
  vi.stubGlobal('navigator', {
    get onLine() {
      return online;
    },
  });
});
afterEach(() => {
  send.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const dispatch = (name: string, event: unknown) => listeners.get(name)?.forEach((listener) => listener(event));

describe('reportBrowserError', () => {
  it('should send an error once Sentry has been fetched', async () => {
    const error = new Error('made up');
    reportBrowserError(error, false);
    expect(send).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(error, false);
  });

  it('should do nothing in a build without a DSN', async () => {
    settings.enabled = false;
    startBrowserReporting();
    reportBrowserError(new Error('made up'));
    await settle();

    expect(addEventListener).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  // What a phone on poor signal, or a laptop that lost its wifi, throws all night. None of it is a fault in
  // the app, the report of it could not be sent anyway, and a poll loop would throw it every few seconds.
  it.each([
    ["no connection, in Safari's words", new TypeError('Load failed')],
    ["no connection, in Chrome's words", new TypeError('Failed to fetch')],
    ["no connection, in Firefox's words", new TypeError('NetworkError when attempting to fetch resource.')],
    ['a read given up on', new DOMException('The operation timed out.', 'TimeoutError')],
    ['a read cancelled', new DOMException('The user aborted a request.', 'AbortError')],
    ['a read aborted by a signal', new Error('signal is aborted without reason')],
    ['a Supabase read that failed to fetch, given as an object', { message: 'TypeError: Failed to fetch', details: '' }],
    ['a rejection that is only a string', 'Failed to fetch'],
    ['a realtime socket closed', new Error('WebSocket is closed before the connection is established.')],
    ['a realtime channel error', new Error('Realtime channel closed unexpectedly')],
    ['a realtime subscribe that timed out', new Error('TIMED_OUT')],
    ['a network error wrapped as a cause', new Error('poll failed', { cause: new TypeError('Failed to fetch') })],
    ['a signed-out or deactivated host being sent to sign in (SignInRequiredError)', Object.assign(new Error('Your sign-in has ended. Taking you to the sign-in page...'), { name: 'SignInRequiredError' })],
    ['the same wording from a copy of that error', new Error('Your sign-in has ended. Taking you to the sign-in page...')],
    ['a fault the server has reported', Object.assign(new Error('An error occurred'), { digest: '123' })],
  ])('should leave out %s', async (_name, error) => {
    reportBrowserError(error);
    await settle();
    expect(send).not.toHaveBeenCalled();
  });

  it('should leave out everything while the device says it is offline', async () => {
    online = false;
    reportBrowserError(new Error('something else entirely'));
    await settle();
    expect(send).not.toHaveBeenCalled();
  });

  it('should still send a real fault, and one that merely mentions a word', async () => {
    const error = new Error('Cannot read properties of undefined (reading rounds)');
    reportBrowserError(error);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(error, true);
  });

  it('should not flood: a poll loop that keeps failing is reported a few times, and then no more', async () => {
    for (let each = 0; each < 500; each += 1) reportBrowserError(new Error(`poll failed ${each}`));
    await settle();
    expect(send.mock.calls.length).toBeGreaterThan(0);
    expect(send.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('should send nothing from a flood of dropped connections', async () => {
    for (let each = 0; each < 500; each += 1) reportBrowserError(new TypeError('Failed to fetch'), false);
    await settle();
    expect(send).not.toHaveBeenCalled();
  });

  it('should not throw when Sentry does', async () => {
    send.mockImplementationOnce(() => {
      throw new Error('sentry is broken');
    });
    expect(() => reportBrowserError(new Error('made up'))).not.toThrow();
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('should not throw for an error that cannot be read', async () => {
    const hostile = {
      get message(): string {
        throw new Error('hostile getter');
      },
    };
    expect(() => reportBrowserError(hostile)).not.toThrow();
    expect(() => reportBrowserError(null)).not.toThrow();
    expect(() => reportBrowserError(undefined, false)).not.toThrow();
    await settle();
  });
});

describe('startBrowserReporting', () => {
  it('should report errors and refusals nothing caught, and not a picture that did not load', async () => {
    startBrowserReporting();
    const error = new Error('nobody caught this');
    const refusal = new Error('nobody waited for this');

    dispatch('error', { error, message: error.message });
    dispatch('error', {}); // a picture or script that did not load has no error
    dispatch('unhandledrejection', { reason: refusal });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));

    expect(send).toHaveBeenCalledWith(error, false);
    expect(send).toHaveBeenCalledWith(refusal, false);
  });

  it('should send nothing for a dropped connection that nothing caught', async () => {
    startBrowserReporting();
    dispatch('unhandledrejection', { reason: new TypeError('Failed to fetch') });
    dispatch('error', { error: new DOMException('aborted', 'AbortError') });
    await settle();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('on a live page, with a game and a link in its address', () => {
  it.each([
    '/host/SESSION',
    '/display/SESSION',
    '/api/display/SESSION/authorize?token=TOKEN',
    '/tv?session=SESSION',
  ])('should report an error from %s and never touch the network itself', async (path) => {
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    vi.stubGlobal('location', { pathname: path.split('?')[0], href: `https://musicbingo.example.invalid${path}` });

    const error = new Error('made up');
    reportBrowserError(error, false);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(error, false);
    // browser-client is mocked, so the only thing that could use the network here is this module.
    expect(network).not.toHaveBeenCalled();
  });
});
