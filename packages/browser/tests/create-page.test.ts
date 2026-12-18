import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const {
  defaultBrowserMock,
  browserListMock,
  cookieExtractMock,
  launchMock,
  connectOverCdpMock,
  contextsMock,
  newContextMock,
  addCookiesMock,
  addInitScriptMock,
  setDefaultTimeoutMock,
  setDefaultNavigationTimeoutMock,
  pagesMock,
  newPageMock,
  gotoMock,
  closeMock,
} = vi.hoisted(() => ({
  defaultBrowserMock: vi.fn(),
  browserListMock: vi.fn(),
  cookieExtractMock: vi.fn(),
  launchMock: vi.fn(),
  connectOverCdpMock: vi.fn(),
  contextsMock: vi.fn(),
  newContextMock: vi.fn(),
  addCookiesMock: vi.fn(),
  addInitScriptMock: vi.fn(),
  setDefaultTimeoutMock: vi.fn(),
  setDefaultNavigationTimeoutMock: vi.fn(),
  pagesMock: vi.fn(),
  newPageMock: vi.fn(),
  gotoMock: vi.fn(),
  closeMock: vi.fn(),
}));

vi.mock("@expect/cookies", async () => {
  const { Effect, Layer, ServiceMap } = await import("effect");

  class Browsers extends ServiceMap.Service<Browsers>()("@cookies/Browsers", {
    make: Effect.succeed({
      defaultBrowser: () => Effect.suspend(() => defaultBrowserMock()),
      list: Effect.suspend(() => browserListMock()),
      register: () => Effect.void,
    }),
  }) {}

  class Cookies extends ServiceMap.Service<Cookies>()("@cookies/Cookies", {
    make: Effect.succeed({
      extract: (profile: unknown) => Effect.suspend(() => cookieExtractMock(profile)),
    }),
  }) {
    static layer = Layer.effect(this, this.make);
  }

  return {
    Browsers,
    Cookies,
    layerLive: Layer.effect(Browsers, Browsers.make),
  };
});

const launchServerMock = vi.hoisted(() => vi.fn());
const connectMock = vi.hoisted(() => vi.fn());
const killServerMock = vi.hoisted(() => vi.fn());
const webkitLaunchMock = vi.hoisted(() => vi.fn());
const firefoxLaunchMock = vi.hoisted(() => vi.fn());

vi.mock("playwright", () => ({
  chromium: {
    launch: launchMock,
    launchServer: launchServerMock,
    connect: connectMock,
    connectOverCDP: connectOverCdpMock,
  },
  webkit: {
    launch: webkitLaunchMock,
  },
  firefox: {
    launch: firefoxLaunchMock,
  },
}));

import { Effect, Fiber, Option } from "effect";
import { Browser, runBrowser } from "../src/browser";
import {
  BROWSER_CLOSE_TIMEOUT_MS,
  CDP_CONNECT_TIMEOUT_MS,
  PAGE_ACTION_TIMEOUT_MS,
  PAGE_NAVIGATION_TIMEOUT_MS,
} from "../src/constants";

const heliumProfile = {
  _tag: "ChromiumBrowser" as const,
  key: "helium",
  profileName: "Default",
  profilePath: "/tmp/helium/Default",
  executablePath: "/usr/bin/helium",
  locale: "en-US",
};

const workProfile = {
  _tag: "ChromiumBrowser" as const,
  key: "helium",
  profileName: "Profile 1",
  profilePath: "/tmp/helium/Profile 1",
  executablePath: "/usr/bin/helium",
  locale: "en-US",
};

const mockCookie = (data: Record<string, unknown>) => ({
  ...data,
  get playwrightFormat() {
    const domain = String(data.domain);
    return {
      name: data.name,
      value: data.value,
      domain: domain.startsWith(".") ? domain : `.${domain}`,
      path: data.path,
      expires: -1,
      secure: data.secure,
      httpOnly: data.httpOnly,
      sameSite: data.sameSite,
    };
  },
});

const profileCookies = [
  mockCookie({
    name: "__Host-session",
    value: "profile-cookie",
    domain: "github.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
  }),
];

const fallbackCookies = [
  mockCookie({
    name: "fallback-session",
    value: "sqlite-cookie",
    domain: "github.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
  }),
];

describe("Browser.createPage cookie reuse", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    gotoMock.mockResolvedValue(undefined);
    newPageMock.mockResolvedValue({ goto: gotoMock });
    addCookiesMock.mockResolvedValue(undefined);
    addInitScriptMock.mockResolvedValue(undefined);
    pagesMock.mockReturnValue([]);
    newContextMock.mockResolvedValue({
      newPage: newPageMock,
      addCookies: addCookiesMock,
      addInitScript: addInitScriptMock,
      setDefaultTimeout: setDefaultTimeoutMock,
      setDefaultNavigationTimeout: setDefaultNavigationTimeoutMock,
      pages: pagesMock,
    });
    closeMock.mockResolvedValue(undefined);
    launchMock.mockResolvedValue({
      newContext: newContextMock,
      close: closeMock,
    });

    defaultBrowserMock.mockReturnValue(Effect.succeed(Option.some(heliumProfile)));
    browserListMock.mockReturnValue(Effect.succeed([heliumProfile, workProfile]));
    cookieExtractMock.mockReturnValue(Effect.succeed(profileCookies));
  });

  it("extracts cookies only from the preferred profile", async () => {
    cookieExtractMock.mockReturnValue(Effect.succeed(profileCookies));

    await runBrowser((browser) => browser.createPage("https://github.com", { cookies: true }));

    expect(newContextMock).toHaveBeenCalledWith({ ignoreHTTPSErrors: true, locale: "en-US" });
    expect(setDefaultTimeoutMock).toHaveBeenCalledWith(PAGE_ACTION_TIMEOUT_MS);
    expect(setDefaultNavigationTimeoutMock).toHaveBeenCalledWith(PAGE_NAVIGATION_TIMEOUT_MS);
    expect(cookieExtractMock).toHaveBeenCalledWith(heliumProfile);
    expect(cookieExtractMock).not.toHaveBeenCalledWith(workProfile);
    expect(addCookiesMock).toHaveBeenCalledWith(
      profileCookies.map((cookie) => cookie.playwrightFormat),
    );
  });

  it("does not fall back to sibling profiles when the preferred profile is empty", async () => {
    cookieExtractMock.mockImplementation((profile: unknown) => {
      if (profile === heliumProfile) return Effect.succeed([]);
      return Effect.succeed(fallbackCookies);
    });

    await runBrowser((browser) => browser.createPage("https://github.com", { cookies: true }));

    expect(cookieExtractMock).toHaveBeenCalledTimes(1);
    expect(cookieExtractMock).toHaveBeenCalledWith(heliumProfile);
    expect(addCookiesMock).toHaveBeenCalledWith([]);
  });
});

describe("Browser.createPage cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    newPageMock.mockRejectedValue(new Error("newPage failed"));
    addInitScriptMock.mockResolvedValue(undefined);
    pagesMock.mockReturnValue([]);
    closeMock.mockResolvedValue(undefined);
    newContextMock.mockResolvedValue({
      newPage: newPageMock,
      addCookies: addCookiesMock,
      addInitScript: addInitScriptMock,
      setDefaultTimeout: setDefaultTimeoutMock,
      setDefaultNavigationTimeout: setDefaultNavigationTimeoutMock,
      pages: pagesMock,
    });
    launchMock.mockResolvedValue({ newContext: newContextMock, close: closeMock });
    contextsMock.mockReturnValue([
      {
        newPage: newPageMock,
        addCookies: addCookiesMock,
        addInitScript: addInitScriptMock,
        setDefaultTimeout: setDefaultTimeoutMock,
        setDefaultNavigationTimeout: setDefaultNavigationTimeoutMock,
        pages: pagesMock,
      },
    ]);
    connectOverCdpMock.mockResolvedValue({ contexts: contextsMock, close: closeMock });
    defaultBrowserMock.mockReturnValue(Effect.succeed(Option.none()));
  });

  it("closes a browser when launch completes after interruption", async () => {
    const launchGate = Promise.withResolvers<never>();
    launchMock.mockReturnValue(launchGate.promise);
    const opening = Effect.runFork(
      Effect.gen(function* () {
        const browser = yield* Browser;
        return yield* browser.createPage(undefined);
      }).pipe(Effect.provide(Browser.layer)),
    );
    await vi.waitFor(() => expect(launchMock).toHaveBeenCalledOnce());

    const interruption = Effect.runPromise(Fiber.interrupt(opening));
    launchGate.resolve({ newContext: newContextMock, close: closeMock } as never);
    await interruption;

    expect(closeMock).toHaveBeenCalledOnce();
  });

  it("closes only the newly created CDP page when setup is interrupted", async () => {
    const pageClose = vi.fn().mockResolvedValue(undefined);
    const existingPageClose = vi.fn();
    newPageMock.mockResolvedValue({ goto: gotoMock, close: pageClose });
    gotoMock.mockReturnValue(new Promise(() => undefined));
    pagesMock.mockReturnValue([
      { evaluate: vi.fn().mockResolvedValue(undefined), close: existingPageClose },
    ]);
    const opening = Effect.runFork(
      Effect.gen(function* () {
        const browser = yield* Browser;
        return yield* browser.createPage("https://example.com", {
          cdpUrl: Option.some("ws://127.0.0.1:9222"),
        });
      }).pipe(Effect.provide(Browser.layer)),
    );
    await vi.waitFor(() => expect(gotoMock).toHaveBeenCalledOnce());

    await Effect.runPromise(Fiber.interrupt(opening));

    expect(pageClose).toHaveBeenCalledOnce();
    expect(existingPageClose).not.toHaveBeenCalled();
    expect(closeMock).toHaveBeenCalledOnce();
  });

  it("closes a launched browser when page setup fails", async () => {
    await expect(runBrowser((browser) => browser.createPage(undefined))).rejects.toThrow(
      "newPage failed",
    );

    expect(closeMock).toHaveBeenCalledOnce();
  });

  it("disconnects an external CDP browser when page setup fails", async () => {
    await expect(
      runBrowser((browser) =>
        browser.createPage(undefined, { cdpUrl: Option.some("ws://127.0.0.1:9222") }),
      ),
    ).rejects.toThrow("newPage failed");

    expect(closeMock).toHaveBeenCalledOnce();
  });
});

describe("Browser.createPage owned process cleanup", () => {
  const ownedServer = { wsEndpoint: () => "ws://127.0.0.1:1/owned", kill: killServerMock };

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    gotoMock.mockResolvedValue(undefined);
    newPageMock.mockResolvedValue({ goto: gotoMock });
    addInitScriptMock.mockResolvedValue(undefined);
    pagesMock.mockReturnValue([]);
    newContextMock.mockResolvedValue({
      newPage: newPageMock,
      addCookies: addCookiesMock,
      addInitScript: addInitScriptMock,
      setDefaultTimeout: setDefaultTimeoutMock,
      setDefaultNavigationTimeout: setDefaultNavigationTimeoutMock,
      pages: pagesMock,
    });
    closeMock.mockResolvedValue(undefined);
    killServerMock.mockResolvedValue(undefined);
    launchServerMock.mockResolvedValue(ownedServer);
    connectMock.mockResolvedValue({ newContext: newContextMock, close: closeMock });
    contextsMock.mockReturnValue([
      {
        newPage: newPageMock,
        addInitScript: addInitScriptMock,
        setDefaultTimeout: setDefaultTimeoutMock,
        setDefaultNavigationTimeout: setDefaultNavigationTimeoutMock,
        pages: pagesMock,
      },
    ]);
    connectOverCdpMock.mockResolvedValue({ contexts: contextsMock, close: closeMock });
    defaultBrowserMock.mockReturnValue(Effect.succeed(Option.none()));
    browserListMock.mockReturnValue(Effect.succeed([]));
  });

  it("launches a recording session through a browser server and kills it on cleanup", async () => {
    const result = await runBrowser((browser) =>
      browser
        .createPage("https://example.com", { videoOutputDir: "/tmp/expect-video" })
        .pipe(Effect.tap((pageResult) => pageResult.cleanup)),
    );

    expect(launchServerMock).toHaveBeenCalledWith(expect.objectContaining({ host: "127.0.0.1" }));
    expect(launchMock).not.toHaveBeenCalled();
    expect(connectMock).toHaveBeenCalledWith("ws://127.0.0.1:1/owned", {
      timeout: CDP_CONNECT_TIMEOUT_MS,
    });
    expect(killServerMock).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ownsBrowserServer: true, isExternalBrowser: false });
  });

  it("keeps plain launch and no owned process for a non-recording session", async () => {
    launchMock.mockResolvedValue({ newContext: newContextMock, close: closeMock });

    const result = await runBrowser((browser) =>
      browser
        .createPage("https://example.com")
        .pipe(Effect.tap((pageResult) => pageResult.cleanup)),
    );

    expect(launchMock).toHaveBeenCalledOnce();
    expect(launchServerMock).not.toHaveBeenCalled();
    expect(killServerMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ownsBrowserServer: false });
  });

  it("kills the owned process even when close hangs during setup failure", async () => {
    vi.useFakeTimers();
    newPageMock.mockRejectedValue(new Error("newPage failed"));
    closeMock.mockReturnValue(new Promise(() => undefined));

    const outcome = runBrowser((browser) =>
      browser.createPage(undefined, { videoOutputDir: "/tmp/expect-video" }),
    ).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(BROWSER_CLOSE_TIMEOUT_MS + 1);

    expect(await outcome).toContain("newPage failed");
    expect(killServerMock).toHaveBeenCalledOnce();
  });

  it("kills the owned process when connecting to it fails", async () => {
    connectMock.mockRejectedValue(new Error("connect failed"));

    await expect(
      runBrowser((browser) =>
        browser.createPage(undefined, { videoOutputDir: "/tmp/expect-video" }),
      ),
    ).rejects.toThrow("connect failed");

    expect(killServerMock).toHaveBeenCalledOnce();
  });

  it("kills the owned process when connecting is interrupted", async () => {
    connectMock.mockReturnValue(new Promise(() => undefined));
    const opening = Effect.runFork(
      Effect.gen(function* () {
        const browser = yield* Browser;
        return yield* browser.createPage(undefined, { videoOutputDir: "/tmp/expect-video" });
      }).pipe(Effect.provide(Browser.layer)),
    );
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalled());

    await Effect.runPromise(Fiber.interrupt(opening));

    expect(killServerMock).toHaveBeenCalledOnce();
  });

  it("never owns or kills a process for an external CDP browser", async () => {
    const result = await runBrowser((browser) =>
      browser
        .createPage(undefined, {
          cdpUrl: Option.some("ws://127.0.0.1:9222"),
          videoOutputDir: "/tmp/expect-video",
        })
        .pipe(Effect.tap((pageResult) => pageResult.cleanup)),
    );

    expect(launchServerMock).not.toHaveBeenCalled();
    expect(killServerMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ownsBrowserServer: false, isExternalBrowser: true });
  });
});

describe("Browser.createPage browserType", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    gotoMock.mockResolvedValue(undefined);
    newPageMock.mockResolvedValue({ goto: gotoMock });
    addCookiesMock.mockResolvedValue(undefined);
    addInitScriptMock.mockResolvedValue(undefined);
    pagesMock.mockReturnValue([]);
    newContextMock.mockResolvedValue({
      newPage: newPageMock,
      addCookies: addCookiesMock,
      addInitScript: addInitScriptMock,
      setDefaultTimeout: setDefaultTimeoutMock,
      setDefaultNavigationTimeout: setDefaultNavigationTimeoutMock,
      pages: pagesMock,
    });
    closeMock.mockResolvedValue(undefined);

    const mockBrowser = {
      newContext: newContextMock,
      close: closeMock,
    };
    launchMock.mockResolvedValue(mockBrowser);
    webkitLaunchMock.mockResolvedValue(mockBrowser);
    firefoxLaunchMock.mockResolvedValue(mockBrowser);

    defaultBrowserMock.mockReturnValue(Effect.succeed(Option.none()));
    browserListMock.mockReturnValue(Effect.succeed([]));
  });

  it("defaults to chromium when browserType is not specified", async () => {
    await runBrowser((browser) => browser.createPage("https://example.com"));

    expect(launchMock).toHaveBeenCalledOnce();
    expect(webkitLaunchMock).not.toHaveBeenCalled();
    expect(firefoxLaunchMock).not.toHaveBeenCalled();
  });

  it("launches webkit when browserType is webkit", async () => {
    await runBrowser((browser) =>
      browser.createPage("https://example.com", { browserType: "webkit" }),
    );

    expect(webkitLaunchMock).toHaveBeenCalledOnce();
    expect(launchMock).not.toHaveBeenCalled();
    expect(firefoxLaunchMock).not.toHaveBeenCalled();
  });

  it("launches firefox when browserType is firefox", async () => {
    await runBrowser((browser) =>
      browser.createPage("https://example.com", { browserType: "firefox" }),
    );

    expect(firefoxLaunchMock).toHaveBeenCalledOnce();
    expect(launchMock).not.toHaveBeenCalled();
    expect(webkitLaunchMock).not.toHaveBeenCalled();
  });

  it("does not pass chromium-specific args for non-chromium engines", async () => {
    await runBrowser((browser) =>
      browser.createPage("https://example.com", { browserType: "webkit" }),
    );

    expect(webkitLaunchMock).toHaveBeenCalledWith(expect.objectContaining({ args: [] }));
  });
});
