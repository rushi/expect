import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { Analytics } from "@expect/shared/observability";
import { Browser } from "../src/browser";
import { McpSession } from "../src/mcp/mcp-session";
import { BROWSER_CLOSE_TIMEOUT_MS } from "../src/constants";

vi.mock("../src/utils/evaluate-runtime", async () => {
  const { Effect } = await import("effect");
  return { evaluateRuntime: () => Effect.void };
});

const createOwnedBrowserHarness = (isCloseHung: boolean) => {
  const killOwnedProcess = vi.fn();
  const saveAs = vi.fn().mockResolvedValue(undefined);
  let pageClosed = false;
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => pageClosed,
    close: vi.fn(async () => {
      pageClosed = true;
    }),
    video: () => ({ saveAs }),
  });
  const browser = Object.assign(new EventEmitter(), {
    isConnected: () => true,
    close: vi.fn(() => (isCloseHung ? new Promise<void>(() => undefined) : Promise.resolve())),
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
      cleanup: Effect.sync(killOwnedProcess).pipe(Effect.as(undefined)),
      isExternalBrowser: false,
      ownsBrowserServer: true,
    });

  return { browser, createPage, killOwnedProcess, saveAs };
};

const runSession = (createPage: typeof Browser.Service.createPage) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* McpSession;
    }).pipe(
      Effect.provide(Layer.effect(McpSession)(McpSession.make)),
      Effect.provide(
        Layer.succeed(Browser, {
          createPage,
          snapshot: () => Effect.die("unused"),
          act: () => Effect.die("unused"),
          annotatedScreenshot: () => Effect.die("unused"),
          waitForNavigationSettle: () => Effect.void,
          preExtractCookies: () => Effect.succeed([]),
          resolveProfile: () => Effect.die("unused"),
          resolveProfilePath: () => Effect.die("unused"),
        }),
      ),
      Effect.provide(Analytics.layerDev),
      Effect.provide(NodeServices.layer),
    ),
  );

describe("McpSession owned browser process cleanup", () => {
  beforeEach(() => {
    vi.stubEnv("EXPECT_COOKIE_BROWSERS", "");
    vi.stubEnv("EXPECT_HEADED", "false");
    vi.stubEnv("EXPECT_CDP_URL", undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("kills the owned browser process after a normal close and saves the video first", async () => {
    const harness = createOwnedBrowserHarness(false);
    const session = await runSession(harness.createPage);
    await Effect.runPromise(session.open("https://example.com"));

    const result = await Effect.runPromise(session.close());

    expect(harness.saveAs).toHaveBeenCalledOnce();
    expect(result?.tmpVideoPath).toBe(harness.saveAs.mock.calls[0]?.[0]);
    expect(harness.browser.close).toHaveBeenCalledOnce();
    expect(harness.killOwnedProcess).toHaveBeenCalledOnce();
  });

  it("reports owned process cleanup warnings in the close result", async () => {
    const harness = createOwnedBrowserHarness(false);
    const warning = "Failed to kill owned browser process; it may still be running.";
    const createPage: typeof Browser.Service.createPage = (url, options = {}) =>
      harness
        .createPage(url, options)
        .pipe(Effect.map((result) => ({ ...result, cleanup: Effect.succeed(warning) })));
    const session = await runSession(createPage);
    await Effect.runPromise(session.open("https://example.com"));

    const result = await Effect.runPromise(session.close());

    expect(result?.closeWarnings).toEqual([warning]);
  });

  it("kills the owned browser process when browser.close hangs", async () => {
    const harness = createOwnedBrowserHarness(true);
    const session = await runSession(harness.createPage);
    await Effect.runPromise(session.open("https://example.com"));
    vi.useFakeTimers();

    const closing = Effect.runPromise(session.close());
    await vi.waitFor(() => expect(harness.browser.close).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(BROWSER_CLOSE_TIMEOUT_MS + 1);
    await closing;

    expect(harness.browser.close).toHaveBeenCalledOnce();
    expect(harness.killOwnedProcess).toHaveBeenCalledOnce();
  });
});
