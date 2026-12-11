import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Fiber, Layer } from "effect";
import { Analytics } from "@expect/shared/observability";
import { Browser } from "../src/browser";
import { McpSession } from "../src/mcp/mcp-session";

const launchSystemChromeMock = vi.hoisted(() => vi.fn());
const killChromeProcessMock = vi.hoisted(() => vi.fn());

vi.mock("../src/chrome-launcher", async () => {
  const { Effect } = await import("effect");
  return {
    launchSystemChrome: (options: unknown) => Effect.suspend(() => launchSystemChromeMock(options)),
    killChromeProcess: (chrome: unknown) => Effect.suspend(() => killChromeProcessMock(chrome)),
  };
});

const chrome = { process: {}, wsUrl: "ws://chrome", userDataDir: "/tmp/chrome" };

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
          resolveProfile: () =>
            Effect.succeed({
              _tag: "ChromiumBrowser",
              key: "chrome",
              profileName: "Default",
              profilePath: "/tmp/chrome/Default",
              executablePath: "/usr/bin/chrome",
              locale: "en-US",
            }),
          resolveProfilePath: () => Effect.die("unused"),
        }),
      ),
      Effect.provide(Analytics.layerDev),
      Effect.provide(NodeServices.layer),
    ),
  );

describe("McpSession system Chrome ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("EXPECT_COOKIE_BROWSERS", "");
    vi.stubEnv("EXPECT_HEADED", "false");
    vi.stubEnv("EXPECT_CDP_URL", undefined);
    vi.stubEnv("EXPECT_PROFILE", "Default");
    launchSystemChromeMock.mockReturnValue(Effect.succeed(chrome));
    killChromeProcessMock.mockReturnValue(Effect.void);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("kills system Chrome when createPage fails", async () => {
    const session = await runSession(() => Effect.die(new Error("createPage failed")));

    await expect(Effect.runPromise(session.open("https://example.com"))).rejects.toThrow();

    expect(launchSystemChromeMock).toHaveBeenCalledOnce();
    expect(killChromeProcessMock).toHaveBeenCalledWith(chrome);
  });

  it("kills system Chrome when createPage is interrupted", async () => {
    const createPage = vi.fn(() => Effect.never);
    const session = await runSession(createPage);
    const openFiber = Effect.runFork(session.open("https://example.com"));
    await vi.waitFor(() => expect(createPage).toHaveBeenCalledOnce());

    await Effect.runPromise(Fiber.interrupt(openFiber));

    expect(launchSystemChromeMock).toHaveBeenCalledOnce();
    expect(killChromeProcessMock).toHaveBeenCalledWith(chrome);
  });
});
