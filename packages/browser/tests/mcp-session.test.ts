import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Fiber, Layer } from "effect";
import { Analytics } from "@expect/shared/observability";
import { Browser } from "../src/browser";
import { McpSession } from "../src/mcp/mcp-session";
import { BROWSER_CLOSE_TIMEOUT_MS, OVERLAY_TEARDOWN_TIMEOUT_MS } from "../src/constants";

const evaluateRuntimeMock = vi.hoisted(() => vi.fn());
vi.mock("../src/utils/evaluate-runtime", async () => {
  const { Effect } = await import("effect");

  return {
    evaluateRuntime: (...args: ReadonlyArray<unknown>) => {
      return evaluateRuntimeMock(...args) ?? Effect.void;
    },
  };
});

const preExtractedCookies = [
  {
    name: "session",
    value: "token",
    domain: ".example.com",
    path: "/",
  },
];

const createBrowserLayer = (options: {
  readonly createPage: typeof Browser.Service.createPage;
  readonly preExtractCookies: typeof Browser.Service.preExtractCookies;
}) =>
  Layer.succeed(Browser, {
    createPage: options.createPage,
    snapshot: () => Effect.die("unused"),
    act: () => Effect.die("unused"),
    annotatedScreenshot: () => Effect.die("unused"),
    waitForNavigationSettle: () => Effect.void,
    preExtractCookies: options.preExtractCookies,
    resolveProfile: () => Effect.die("unused"),
    resolveProfilePath: () => Effect.die("unused"),
  });

const runSession = (browserLayer: Layer.Layer<Browser>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* McpSession;
    }).pipe(
      Effect.provide(Layer.effect(McpSession)(McpSession.make)),
      Effect.provide(browserLayer),
      Effect.provide(Analytics.layerDev),
      Effect.provide(NodeServices.layer),
    ),
  );

describe("McpSession cookie pre-extraction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("EXPECT_COOKIE_BROWSERS", "chrome");
    vi.stubEnv("EXPECT_LIVE_VIEW_URL", "http://127.0.0.1:3001/live");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("waits for the in-flight pre-extraction before opening", async () => {
    let resolvePreExtractedCookies!: (value: typeof preExtractedCookies) => void;
    const extractionPromise = new Promise<typeof preExtractedCookies>((resolve) => {
      resolvePreExtractedCookies = resolve;
    });

    const createPageCalls: Array<{ url: string | undefined; cookies: unknown }> = [];
    const createPage: typeof Browser.Service.createPage = (url, options = {}) => {
      createPageCalls.push({ url, cookies: options.cookies });
      return Effect.succeed({
        browser: {
          isConnected: () => true,
          once: () => {},
        } as never,
        context: {
          cookies: () =>
            Promise.resolve(Array.isArray(options.cookies) ? options.cookies : preExtractedCookies),
        } as never,
        page: {
          on: () => {},
          once: () => {},
          isClosed: () => false,
          video: () => undefined,
        } as never,
        cleanup: Effect.succeed(undefined),
        isExternalBrowser: false,
        ownsBrowserServer: false,
      });
    };
    let preExtractCookiesCallCount = 0;
    const preExtractCookies: typeof Browser.Service.preExtractCookies = () => {
      preExtractCookiesCallCount++;
      return Effect.promise(() => extractionPromise).pipe(
        Effect.map((cookies) => cookies as never),
      );
    };
    const session = await runSession(
      createBrowserLayer({
        createPage,
        preExtractCookies,
      }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const openFiber = yield* session
          .open("https://example.com", { cookies: true })
          .pipe(Effect.forkChild);

        yield* Effect.sleep("10 millis");
        expect(createPageCalls).toHaveLength(0);

        resolvePreExtractedCookies(preExtractedCookies);

        const result = yield* Fiber.join(openFiber);
        expect(result.injectedCookieCount).toBe(preExtractedCookies.length);
      }),
    );

    expect(preExtractCookiesCallCount).toBe(1);
    expect(createPageCalls).toHaveLength(1);
    expect(createPageCalls[0]).toMatchObject({
      url: "https://example.com",
      cookies: preExtractedCookies,
    });
  });

  it("reuses an empty completed pre-extraction result without passing boolean cookies", async () => {
    const createPageCalls: Array<{ url: string | undefined; cookies: unknown }> = [];
    const createPage: typeof Browser.Service.createPage = (url, options = {}) => {
      createPageCalls.push({ url, cookies: options.cookies });
      return Effect.succeed({
        browser: {
          isConnected: () => true,
          once: () => {},
        } as never,
        context: {
          cookies: () => Promise.resolve([]),
        } as never,
        page: {
          on: () => {},
          once: () => {},
          isClosed: () => false,
          video: () => undefined,
        } as never,
        cleanup: Effect.succeed(undefined),
        isExternalBrowser: false,
        ownsBrowserServer: false,
      });
    };
    let preExtractCookiesCallCount = 0;
    const preExtractCookies: typeof Browser.Service.preExtractCookies = () => {
      preExtractCookiesCallCount++;
      return Effect.succeed([] as never);
    };
    const session = await runSession(
      createBrowserLayer({
        createPage,
        preExtractCookies,
      }),
    );

    await Effect.runPromise(session.open("https://example.com", { cookies: true }));

    expect(preExtractCookiesCallCount).toBe(1);
    expect(createPageCalls).toHaveLength(1);
    expect(createPageCalls[0]).toMatchObject({
      url: "https://example.com",
      cookies: [],
    });
  });

  it("interrupts and awaits pre-extraction when closing without a browser session", async () => {
    const extractionStarted = vi.fn();
    const extractionInterrupted = vi.fn();
    const preExtractCookies = vi.fn(() =>
      Effect.sync(extractionStarted).pipe(
        Effect.flatMap(() => Effect.never),
        Effect.ensuring(Effect.sync(extractionInterrupted)),
      ),
    );
    const session = await runSession(
      createBrowserLayer({
        createPage: () => Effect.die("unused"),
        preExtractCookies,
      }),
    );
    await vi.waitFor(() => expect(extractionStarted).toHaveBeenCalledOnce());

    const result = await Effect.runPromise(session.close());

    expect(result).toBeUndefined();
    expect(extractionInterrupted).toHaveBeenCalledOnce();
  });

  it("resumes an open waiting for cookies when close interrupts extraction", async () => {
    const extractionStarted = vi.fn();
    const extractionInterrupted = vi.fn();
    const harness = createPageHarness();
    let receivedCookies: unknown;
    const createPage: typeof Browser.Service.createPage = (url, options = {}) => {
      receivedCookies = options.cookies;
      return harness.createPage(url, options);
    };
    const session = await runSession(
      createBrowserLayer({
        createPage,
        preExtractCookies: () =>
          Effect.sync(extractionStarted).pipe(
            Effect.flatMap(() => Effect.never),
            Effect.ensuring(Effect.sync(extractionInterrupted)),
          ),
      }),
    );
    await vi.waitFor(() => expect(extractionStarted).toHaveBeenCalledOnce());
    const openFiber = Effect.runFork(session.open("https://example.com", { cookies: true }));
    await Effect.runPromise(Effect.sleep("10 millis"));

    const closeResult = await Effect.runPromise(session.close());
    const openResult = await Effect.runPromise(Fiber.join(openFiber));

    expect(closeResult).toBeDefined();
    expect(openResult.injectedCookieCount).toBe(0);
    expect(receivedCookies).toBe(true);
    expect(extractionInterrupted).toHaveBeenCalledOnce();
    expect(await Effect.runPromise(session.close())).toBeUndefined();
  });
});

const createPageHarness = (isExternalBrowser = false, videoPath?: string) => {
  let pageClosed = false;
  let browserConnected = true;
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => pageClosed,
    close: vi.fn(async () => {
      if (pageClosed) {
        return;
      }
      pageClosed = true;
      page.emit("close");
    }),
    video: () => (videoPath ? { path: () => Promise.resolve(videoPath) } : undefined),
  });
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => browserConnected,
    close: vi.fn(async () => {
      if (!browserConnected) {
        return;
      }
      browserConnected = false;
      browser.emit("disconnected");
    }),
  });
  const context = {
    cookies: vi.fn().mockResolvedValue([]),
    addInitScript: vi.fn().mockResolvedValue(undefined),
  };
  const createPage: typeof Browser.Service.createPage = () =>
    Effect.succeed({
      browser: browser as never,
      context: context as never,
      page: page as never,
      cleanup: Effect.succeed(undefined),
      isExternalBrowser,
      ownsBrowserServer: false,
    });

  return {
    browser,
    createPage,
    page,
    setBrowserConnected: (connected: boolean) => {
      browserConnected = connected;
    },
    setPageClosed: (closed: boolean) => {
      pageClosed = closed;
    },
  };
};

describe("McpSession lifecycle cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("EXPECT_COOKIE_BROWSERS", "");
    vi.stubEnv("EXPECT_HEADED", "false");
    vi.stubEnv("EXPECT_CDP_URL", undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("returns and preserves artifacts after automatic invalidation", async () => {
    const videoPath = "/tmp/expect-invalidated-session.webm";
    const first = createPageHarness(false, videoPath);
    const second = createPageHarness();
    const harnesses = [first, second];
    const createPage: typeof Browser.Service.createPage = () => {
      const harness = harnesses.shift();
      if (!harness) {
        return Effect.die("unexpected createPage call");
      }
      return harness.createPage(undefined);
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );
    await Effect.runPromise(session.open("https://first.example.com"));
    await Effect.runPromise(session.saveScreenshot(Buffer.from("screenshot")));
    first.setPageClosed(true);
    first.page.emit("close");

    const invalidatedResult = await Effect.runPromise(session.close());

    expect(invalidatedResult).toMatchObject({ videoPath, screenshotPaths: [expect.any(String)] });
    expect(await Effect.runPromise(session.close())).toEqual(invalidatedResult);

    await Effect.runPromise(session.open("https://second.example.com"));
    const reopenedResult = await Effect.runPromise(session.close());
    expect(reopenedResult).not.toEqual(invalidatedResult);
    expect(await Effect.runPromise(session.close())).toBeUndefined();
  });

  it("preserves invalidated artifacts when a replacement open fails", async () => {
    const videoPath = "/tmp/expect-failed-replacement.webm";
    const first = createPageHarness(false, videoPath);
    let createPageCalls = 0;
    const createPage: typeof Browser.Service.createPage = () => {
      createPageCalls += 1;
      if (createPageCalls === 1) {
        return first.createPage(undefined);
      }
      return Effect.die(new Error("replacement failed"));
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );
    await Effect.runPromise(session.open("https://first.example.com"));
    await Effect.runPromise(session.saveScreenshot(Buffer.from("screenshot")));
    first.setPageClosed(true);
    first.page.emit("close");

    await expect(
      Effect.runPromise(session.open("https://replacement.example.com")),
    ).rejects.toThrow("replacement failed");

    const result = await Effect.runPromise(session.close());
    expect(result).toMatchObject({ videoPath, screenshotPaths: [expect.any(String)] });
  });

  it("awaits inline invalidation before returning artifacts to a concurrent close", async () => {
    const videoPath = "/tmp/expect-inline-invalidation.webm";
    const first = createPageHarness(false, videoPath);
    const browserCloseStarted = vi.fn();
    const closeGate = Promise.withResolvers<void>();
    first.browser.close.mockImplementation(() => {
      browserCloseStarted();
      return closeGate.promise.then(() => {
        first.setBrowserConnected(false);
        first.browser.emit("disconnected");
      });
    });
    let createPageCalls = 0;
    const createPage: typeof Browser.Service.createPage = () => {
      createPageCalls += 1;
      if (createPageCalls === 1) {
        return first.createPage(undefined);
      }
      return Effect.die(new Error("replacement failed"));
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );
    await Effect.runPromise(session.open("https://first.example.com"));
    await Effect.runPromise(session.saveScreenshot(Buffer.from("screenshot")));
    first.setPageClosed(true);
    const openFiber = Effect.runFork(session.open("https://replacement.example.com"));
    await vi.waitFor(() => expect(browserCloseStarted).toHaveBeenCalledOnce());

    const closeFiber = Effect.runFork(session.close());
    let closeCompleted = false;
    void Effect.runPromise(Fiber.join(closeFiber)).then(() => {
      closeCompleted = true;
    });
    await Effect.runPromise(Effect.sleep("10 millis"));
    expect(closeCompleted).toBe(false);

    closeGate.resolve();
    await vi.waitFor(() => expect(createPageCalls).toBe(2));
    await Effect.runPromise(Fiber.join(openFiber)).catch(() => undefined);
    const result = await Effect.runPromise(Fiber.join(closeFiber));

    expect(result).toMatchObject({ videoPath, screenshotPaths: [expect.any(String)] });
  });

  it("closes an external page before disconnecting its CDP browser", async () => {
    const harness = createPageHarness(true);
    const session = await runSession(
      createBrowserLayer({
        createPage: harness.createPage,
        preExtractCookies: () => Effect.succeed([]),
      }),
    );
    await Effect.runPromise(session.open("https://example.com"));

    await Effect.runPromise(session.close());
    await Effect.runPromise(session.close());

    expect(harness.page.close).toHaveBeenCalledOnce();
    expect(harness.browser.close).toHaveBeenCalledOnce();
    expect(harness.page.close.mock.invocationCallOrder[0]).toBeLessThan(
      harness.browser.close.mock.invocationCallOrder[0],
    );
  });

  it("does not let a stale page event clear a newer session", async () => {
    const first = createPageHarness();
    const second = createPageHarness();
    const harnesses = [first, second];
    const createPage: typeof Browser.Service.createPage = () => {
      const harness = harnesses.shift();
      if (!harness) {
        return Effect.die("unexpected createPage call");
      }
      return harness.createPage(undefined);
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );
    await Effect.runPromise(session.open("https://first.example.com"));
    await Effect.runPromise(session.open("https://second.example.com"));

    first.page.emit("close");
    const { promise: flushed, resolve: flush } = Promise.withResolvers<void>();
    setImmediate(flush);
    await flushed;

    expect(session.hasSession()).toBe(true);
    expect(await Effect.runPromise(session.requirePage())).toBe(second.page);
    await Effect.runPromise(session.close());
  });

  it("disposes a closed stale session before reopening", async () => {
    const first = createPageHarness();
    const second = createPageHarness();
    const harnesses = [first, second];
    const createPage: typeof Browser.Service.createPage = () => {
      const harness = harnesses.shift();
      if (!harness) {
        return Effect.die("unexpected createPage call");
      }
      return harness.createPage(undefined);
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );
    await Effect.runPromise(session.open("https://first.example.com"));
    first.setPageClosed(true);

    expect(session.hasSession()).toBe(false);
    await Effect.runPromise(session.open("https://second.example.com"));

    expect(first.browser.close).toHaveBeenCalledOnce();
    expect(await Effect.runPromise(session.requirePage())).toBe(second.page);
    await Effect.runPromise(session.close());
  });

  it("invalidates and disposes a session when its browser disconnects", async () => {
    const harness = createPageHarness();
    const session = await runSession(
      createBrowserLayer({
        createPage: harness.createPage,
        preExtractCookies: () => Effect.succeed([]),
      }),
    );
    await Effect.runPromise(session.open("https://example.com"));
    harness.setBrowserConnected(false);

    harness.browser.emit("disconnected");
    await vi.waitFor(() => expect(session.hasSession()).toBe(false));
    await Effect.runPromise(session.close());

    expect(harness.browser.close).toHaveBeenCalledOnce();
  });

  it("bounds overlay teardown before closing the browser", async () => {
    vi.useFakeTimers();
    evaluateRuntimeMock.mockReturnValue(Effect.never);
    const harness = createPageHarness();
    const session = await runSession(
      createBrowserLayer({
        createPage: harness.createPage,
        preExtractCookies: () => Effect.succeed([]),
      }),
    );
    await Effect.runPromise(session.open("https://example.com"));
    const closing = Effect.runPromise(session.close());

    await vi.waitFor(() => expect(evaluateRuntimeMock).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(OVERLAY_TEARDOWN_TIMEOUT_MS);
    await closing;

    expect(harness.browser.close).toHaveBeenCalledOnce();
  });
});

describe("McpSession lifecycle serialization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    evaluateRuntimeMock.mockReturnValue(Effect.void);
    vi.stubEnv("EXPECT_COOKIE_BROWSERS", "");
    vi.stubEnv("EXPECT_HEADED", "false");
    vi.stubEnv("EXPECT_CDP_URL", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("disposes a session installed before a concurrent open", async () => {
    const first = createPageHarness();
    const second = createPageHarness();
    const firstPageGate = Promise.withResolvers<void>();
    let createPageCalls = 0;
    const createPage: typeof Browser.Service.createPage = () => {
      createPageCalls += 1;
      if (createPageCalls === 1) {
        return Effect.promise(() => firstPageGate.promise).pipe(Effect.flatMap(first.createPage));
      }
      return second.createPage(undefined);
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );

    const firstOpen = Effect.runPromise(session.open("https://first.example.com"));
    await vi.waitFor(() => expect(createPageCalls).toBe(1));
    const secondOpen = Effect.runPromise(session.open("https://second.example.com"));
    firstPageGate.resolve();
    await firstOpen;
    await secondOpen;

    expect(createPageCalls).toBe(2);
    expect(first.browser.close).toHaveBeenCalledOnce();
    await Effect.runPromise(session.close());
  });

  it("cancels a queued open before it can replace the active session", async () => {
    const first = createPageHarness();
    const firstPageGate = Promise.withResolvers<void>();
    let createPageCalls = 0;
    const createPage: typeof Browser.Service.createPage = () => {
      createPageCalls += 1;
      return Effect.promise(() => firstPageGate.promise).pipe(Effect.flatMap(first.createPage));
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );

    const firstOpen = Effect.runPromise(session.open("https://first.example.com"));
    await vi.waitFor(() => expect(createPageCalls).toBe(1));
    const queuedOpen = Effect.runFork(session.open("https://cancelled.example.com"));
    await Effect.runPromise(Fiber.interrupt(queuedOpen));
    firstPageGate.resolve();
    await firstOpen;

    expect(createPageCalls).toBe(1);
    expect(session.hasSession()).toBe(true);
    await Effect.runPromise(session.close());
  });

  it("closes a session installed by an in-flight open", async () => {
    const harness = createPageHarness();
    const pageGate = Promise.withResolvers<void>();
    const createPage: typeof Browser.Service.createPage = () =>
      Effect.promise(() => pageGate.promise).pipe(Effect.flatMap(harness.createPage));
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );

    const opening = Effect.runPromise(session.open("https://example.com"));
    const closing = Effect.runPromise(session.close());
    pageGate.resolve();
    await opening;
    const result = await closing;

    expect(result).toBeDefined();
    expect(harness.browser.close).toHaveBeenCalledOnce();
  });
});

describe("McpSession close honesty", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    evaluateRuntimeMock.mockReset();
    vi.stubEnv("EXPECT_COOKIE_BROWSERS", "");
    vi.stubEnv("EXPECT_HEADED", "false");
    vi.stubEnv("EXPECT_CDP_URL", undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("reports no warnings for a clean close", async () => {
    const harness = createPageHarness();
    const session = await runSession(
      createBrowserLayer({
        createPage: harness.createPage,
        preExtractCookies: () => Effect.succeed([]),
      }),
    );
    await Effect.runPromise(session.open("https://example.com"));

    const result = await Effect.runPromise(session.close());

    expect(result?.closeWarnings).toEqual([]);
  });

  it("reports a browser close timeout instead of a clean close", async () => {
    vi.useFakeTimers();
    const harness = createPageHarness();
    harness.browser.close.mockImplementation(() => new Promise<void>(() => {}));
    const session = await runSession(
      createBrowserLayer({
        createPage: harness.createPage,
        preExtractCookies: () => Effect.succeed([]),
      }),
    );
    await Effect.runPromise(session.open("https://example.com"));

    const closing = Effect.runPromise(session.close());
    await vi.advanceTimersByTimeAsync(BROWSER_CLOSE_TIMEOUT_MS);
    const result = await closing;

    expect(result?.closeWarnings).toEqual([
      expect.stringContaining("Timed out closing browser connection"),
    ]);
  });

  it("reports an external page close timeout", async () => {
    vi.useFakeTimers();
    const harness = createPageHarness(true);
    harness.page.close.mockImplementation(() => new Promise<void>(() => {}));
    const session = await runSession(
      createBrowserLayer({
        createPage: harness.createPage,
        preExtractCookies: () => Effect.succeed([]),
      }),
    );
    await Effect.runPromise(session.open("https://example.com"));

    const closing = Effect.runPromise(session.close());
    await vi.advanceTimersByTimeAsync(BROWSER_CLOSE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(BROWSER_CLOSE_TIMEOUT_MS);
    const result = await closing;

    expect(result?.closeWarnings).toEqual([
      expect.stringContaining("Timed out closing browser page"),
    ]);
  });

  it("makes a later open wait for the disposal of an abandoned close", async () => {
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    const first = createPageHarness();
    const second = createPageHarness();
    const releaseFirstClose = Promise.withResolvers<void>();
    first.browser.close.mockImplementation(() => releaseFirstClose.promise);
    const harnesses = [first, second];
    const createPageCalls = vi.fn();
    const createPage: typeof Browser.Service.createPage = () => {
      createPageCalls();
      const harness = harnesses.shift();
      if (!harness) {
        return Effect.die("unexpected createPage call");
      }
      return harness.createPage(undefined);
    };
    const session = await runSession(
      createBrowserLayer({ createPage, preExtractCookies: () => Effect.succeed([]) }),
    );
    await Effect.runPromise(session.open("https://first.example.com"));

    const closing = Effect.runFork(session.close());
    await settle();
    closing.interruptUnsafe();
    const reopening = Effect.runPromise(session.open("https://second.example.com"));
    await settle();

    expect(createPageCalls).toHaveBeenCalledTimes(1);

    releaseFirstClose.resolve();
    await reopening;

    expect(createPageCalls).toHaveBeenCalledTimes(2);
    expect(await Effect.runPromise(session.requirePage())).toBe(second.page);
    await Effect.runPromise(session.close());
  });
});
