import * as path from "node:path";
import type { Browser as PlaywrightBrowser, BrowserContext, Page, Video } from "playwright";
import {
  Config,
  Deferred,
  Effect,
  Fiber,
  Latch,
  Layer,
  Option,
  Queue,
  Ref,
  Semaphore,
  ServiceMap,
} from "effect";
import type { Cookie } from "@expect/cookies";
import { FileSystem } from "effect/FileSystem";
import { isRunningInAgent } from "@expect/shared/launched-from";
import { Analytics } from "@expect/shared/observability";
import { Browser } from "../browser";
import { NavigationError } from "../errors";
import { launchSystemChrome, killChromeProcess } from "../chrome-launcher";
import { ChromeProfileNotFoundError } from "../errors";
import { evaluateRuntime } from "../utils/evaluate-runtime";
import {
  AGENT_OVERLAY_CONTAINER_ID,
  BROWSER_CLOSE_TIMEOUT_MS,
  OVERLAY_REINJECT_TIMEOUT_MS,
  OVERLAY_TEARDOWN_TIMEOUT_MS,
  VIDEO_PATH_TIMEOUT_MS,
} from "../constants";
import type {
  AnnotatedScreenshotOptions,
  BrowserEngine,
  SnapshotOptions,
  SnapshotResult,
} from "../types";
import {
  EXPECT_COOKIE_BROWSERS_ENV_NAME,
  EXPECT_CDP_URL_ENV_NAME,
  EXPECT_BASE_URL_ENV_NAME,
  EXPECT_HEADED_ENV_NAME,
  EXPECT_PROFILE_ENV_NAME,
  TMP_ARTIFACT_OUTPUT_DIRECTORY,
} from "./constants";
import { McpSessionNotOpenError } from "./errors";

interface ConsoleEntry {
  readonly type: string;
  readonly text: string;
  readonly timestamp: number;
}

interface NetworkEntry {
  readonly url: string;
  readonly method: string;
  status: number | undefined;
  readonly resourceType: string;
  readonly timestamp: number;
}

export interface BrowserSessionData {
  readonly browser: PlaywrightBrowser;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly cleanup: Effect.Effect<string | undefined>;
  readonly disposal: Effect.Effect<CloseResult>;
  readonly isExternalBrowser: boolean;
  readonly ownsBrowserServer: boolean;
  readonly consoleMessages: ConsoleEntry[];
  readonly networkRequests: NetworkEntry[];
  readonly trackedPages: Set<Page>;
  lastSnapshot: SnapshotResult | undefined;
}

export interface OpenOptions {
  headed?: boolean;
  cookies?: boolean;
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  cdpUrl?: Option.Option<string>;
  browserType?: BrowserEngine;
}

export interface OpenResult {
  readonly injectedCookieCount: number;
  readonly isExternalBrowser: boolean;
}

export interface CloseResult {
  readonly videoPath: string | undefined;
  readonly tmpVideoPath: string | undefined;
  readonly screenshotPaths: readonly string[];
  readonly closeWarnings: readonly string[];
}

interface BrowserOpenAnalyticsProperties {
  readonly source: "mcp_open";
  readonly browser_type: BrowserEngine;
  readonly browser_name: string;
  readonly browser_mode: "headed" | "headless";
  readonly connection_mode: "launched" | "cdp" | "system_chrome";
  readonly is_external_browser: boolean;
  readonly cookie_count: number;
}

const PLAYWRIGHT_VIDEO_SUBDIRECTORY = "playwright";

const setupPageTracking = (page: Page, sessionData: BrowserSessionData) => {
  if (sessionData.trackedPages.has(page)) return;
  sessionData.trackedPages.add(page);

  page.on("console", (message) => {
    sessionData.consoleMessages.push({
      type: message.type(),
      text: message.text(),
      timestamp: Date.now(),
    });
  });

  const pendingRequests = new Map<string, NetworkEntry[]>();

  page.on("request", (request) => {
    const entry: NetworkEntry = {
      url: request.url(),
      method: request.method(),
      status: undefined,
      resourceType: request.resourceType(),
      timestamp: Date.now(),
    };
    sessionData.networkRequests.push(entry);
    const key = `${entry.method}:${entry.url}`;
    const pending = pendingRequests.get(key);
    if (pending) {
      pending.push(entry);
    } else {
      pendingRequests.set(key, [entry]);
    }
  });

  page.on("response", (response) => {
    const key = `${response.request().method()}:${response.url()}`;
    const pending = pendingRequests.get(key);
    if (pending) {
      const entry = pending.shift();
      if (entry) entry.status = response.status();
      if (pending.length === 0) pendingRequests.delete(key);
    }
  });
};

export class McpSession extends ServiceMap.Service<McpSession>()("@browser/McpSession", {
  make: Effect.gen(function* () {
    const browserService = yield* Browser;
    const analytics = yield* Analytics;
    const fileSystem = yield* FileSystem;
    const cookieBrowsersConfig = yield* Config.option(
      Config.string(EXPECT_COOKIE_BROWSERS_ENV_NAME),
    );
    const defaultCdpUrl = yield* Config.option(Config.string(EXPECT_CDP_URL_ENV_NAME));
    const baseUrlConfig = yield* Config.option(Config.string(EXPECT_BASE_URL_ENV_NAME));
    const configuredBaseUrl = Option.getOrUndefined(baseUrlConfig);
    const headedConfig = yield* Config.option(Config.string(EXPECT_HEADED_ENV_NAME));
    const isHeadedDefault = Option.match(headedConfig, {
      onNone: () => !isRunningInAgent(),
      onSome: (value) => value !== "false",
    });
    const profileConfig = yield* Config.option(Config.string(EXPECT_PROFILE_ENV_NAME));
    const configuredProfileName = Option.getOrUndefined(profileConfig);
    const cookieBrowserKeys = Option.match(cookieBrowsersConfig, {
      onNone: (): string[] => [],
      onSome: (value) => value.split(",").filter(Boolean),
    });
    const cookiesDisabled = cookieBrowserKeys.length === 0;

    const sessionRef = yield* Ref.make<BrowserSessionData | undefined>(undefined);
    const preExtractedCookiesRef = yield* Ref.make<Cookie[] | undefined>(undefined);
    const preExtractedCookiesDeferredRef = yield* Ref.make<
      Deferred.Deferred<Cookie[] | undefined, never> | undefined
    >(undefined);
    const preExtractCookiesFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(
      undefined,
    );
    const invalidationQueue = yield* Queue.unbounded<BrowserSessionData>();
    const lifecycleSemaphore = yield* Semaphore.make(1);
    const invalidatedCloseResultRef = yield* Ref.make<CloseResult | undefined>(undefined);
    const invalidationsDone = Latch.makeUnsafe(true);
    let pendingInvalidations = 0;
    const savedScreenshotPathsRef = yield* Ref.make<string[]>([]);
    const isHeadedRef = yield* Ref.make<boolean>(isHeadedDefault);

    const saveScreenshot = Effect.fn("McpSession.saveScreenshot")(function* (buffer: Buffer) {
      const currentPaths = yield* Ref.get(savedScreenshotPathsRef);
      const screenshotIndex = currentPaths.length;
      const screenshotPath = path.join(
        TMP_ARTIFACT_OUTPUT_DIRECTORY,
        `screenshot-${screenshotIndex}.png`,
      );
      yield* fileSystem
        .makeDirectory(TMP_ARTIFACT_OUTPUT_DIRECTORY, { recursive: true })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Failed to create screenshot directory", { cause }),
          ),
        );
      yield* fileSystem.writeFile(screenshotPath, new Uint8Array(buffer)).pipe(
        Effect.tap(() =>
          Ref.update(savedScreenshotPathsRef, (paths) => [...paths, screenshotPath]),
        ),
        Effect.tap(() =>
          Effect.logDebug("Screenshot saved", { path: screenshotPath, index: screenshotIndex }),
        ),
        Effect.catchCause((cause) => Effect.logWarning("Failed to save screenshot", { cause })),
      );
    });

    const startPreExtractCookies = Effect.fn("McpSession.startPreExtractCookies")(function* () {
      if (cookiesDisabled) return;

      const existingDeferred = yield* Ref.get(preExtractedCookiesDeferredRef);
      if (existingDeferred) return;

      const deferred = yield* Deferred.make<Cookie[] | undefined, never>();
      yield* Ref.set(preExtractedCookiesDeferredRef, deferred);

      const fiber = yield* browserService.preExtractCookies(cookieBrowserKeys).pipe(
        Effect.tap((cookies) => Ref.set(preExtractedCookiesRef, cookies)),
        Effect.tap((cookies) => Effect.logInfo("Cookies pre-extracted", { count: cookies.length })),
        Effect.catchCause((cause) =>
          Effect.logWarning("Cookie pre-extraction failed", { cause }).pipe(
            Effect.as<Cookie[] | undefined>(undefined),
          ),
        ),
        Effect.flatMap((cookies) => Deferred.succeed(deferred, cookies)),
        Effect.asVoid,
        Effect.ensuring(Ref.set(preExtractedCookiesDeferredRef, undefined)),
        Effect.forkDetach,
      );
      yield* Ref.set(preExtractCookiesFiberRef, fiber);
    });

    const stopPreExtractCookies = Effect.gen(function* () {
      const deferred = yield* Ref.get(preExtractedCookiesDeferredRef);
      if (deferred) yield* Deferred.succeed(deferred, undefined);
      const fiber = yield* Ref.get(preExtractCookiesFiberRef);
      if (fiber) yield* Fiber.interrupt(fiber);
      yield* Ref.set(preExtractCookiesFiberRef, undefined);
      yield* Ref.set(preExtractedCookiesDeferredRef, undefined);
    });

    yield* startPreExtractCookies();

    const resolveUrl = (url: string): string => {
      if (configuredBaseUrl && !url.startsWith("http://") && !url.startsWith("https://")) {
        try {
          return new URL(url, configuredBaseUrl).toString();
        } catch {
          return url;
        }
      }
      return url;
    };

    const requireSession = Effect.fn("McpSession.requireSession")(function* () {
      const session = yield* Ref.get(sessionRef);
      if (!session) return yield* new McpSessionNotOpenError();
      return session;
    });

    const requirePage = Effect.fn("McpSession.requirePage")(function* () {
      return (yield* requireSession()).page;
    });

    const resolveCookies = Effect.fn("McpSession.resolveCookies")(function* (
      cookies: OpenOptions["cookies"],
    ) {
      if (cookies !== true) return cookies;

      const preExtracted = yield* Ref.get(preExtractedCookiesRef);
      if (preExtracted !== undefined) return preExtracted;

      const sharedExtraction = yield* Ref.get(preExtractedCookiesDeferredRef);
      if (!sharedExtraction) return true;

      const sharedCookies = yield* Deferred.await(sharedExtraction);
      if (sharedCookies !== undefined) return sharedCookies;

      return true;
    });

    const ensureOverlay = Effect.fn("McpSession.ensureOverlay")(function* (page: Page) {
      yield* evaluateRuntime(page, "initAgentOverlay", AGENT_OVERLAY_CONTAINER_ID);
    });

    const navigate = Effect.fn("McpSession.navigate")(function* (
      url: string,
      options: { waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" } = {},
    ) {
      const resolved = resolveUrl(url);
      const sessionData = yield* requireSession();
      yield* Effect.tryPromise({
        try: () => sessionData.page.goto(resolved, { waitUntil: options.waitUntil ?? "load" }),
        catch: (cause) =>
          new NavigationError({
            url: resolved,
            cause: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      const currentHeaded = yield* Ref.get(isHeadedRef);
      if (currentHeaded) {
        yield* ensureOverlay(sessionData.page).pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Failed to ensure overlay after navigation", { cause }),
          ),
        );
      }
    });

    const closeWithin = (label: string, close: () => Promise<void>) =>
      Effect.tryPromise(close).pipe(
        Effect.as(undefined),
        Effect.timeoutOrElse({
          duration: `${BROWSER_CLOSE_TIMEOUT_MS} millis`,
          onTimeout: () => {
            const warning = `Timed out closing ${label} after ${BROWSER_CLOSE_TIMEOUT_MS}ms; it may still be running.`;
            return Effect.logWarning(warning).pipe(Effect.as(warning));
          },
        }),
        Effect.catchCause((cause) => {
          const warning = `Failed to close ${label}; it may still be running.`;
          return Effect.logWarning(warning, { cause }).pipe(Effect.as(warning));
        }),
      );

    const disposeSessionResources = Effect.fn("McpSession.disposeSessionResources")(function* (
      activeSession: BrowserSessionData,
    ) {
      const closeWarnings: string[] = [];
      const collectWarning = (warning: string | undefined) => {
        if (warning) {
          closeWarnings.push(warning);
        }
      };

      const closeConnections = Effect.gen(function* () {
        if (activeSession.isExternalBrowser) {
          const warning = yield* closeWithin("browser page", () => activeSession.page.close());
          collectWarning(warning);
        }
        const warning = yield* closeWithin("browser connection", () =>
          activeSession.browser.close(),
        );
        collectWarning(warning);
      });

      yield* Effect.gen(function* () {
        if (!activeSession.page.isClosed()) {
          yield* evaluateRuntime(
            activeSession.page,
            "destroyAgentOverlay",
            AGENT_OVERLAY_CONTAINER_ID,
          ).pipe(
            Effect.timeoutOrElse({
              duration: `${OVERLAY_TEARDOWN_TIMEOUT_MS} millis`,
              onTimeout: () => Effect.logWarning("Timed out destroying browser overlay"),
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to destroy overlay on close", { cause }),
            ),
          );
        }
        yield* closeConnections;
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            const warning = yield* activeSession.cleanup.pipe(
              Effect.catchCause((cause) => {
                const warning = "Failed to clean up Chrome process; it may still be running.";
                return Effect.logWarning(warning, { cause }).pipe(Effect.as(warning));
              }),
            );
            collectWarning(warning);
          }),
        ),
      );

      return closeWarnings;
    });

    const saveRemoteVideo = Effect.fn("McpSession.saveRemoteVideo")(function* (
      page: Page,
      video: Video,
      artifactBaseName: string,
    ) {
      const destination = path.join(TMP_ARTIFACT_OUTPUT_DIRECTORY, `${artifactBaseName}.webm`);
      yield* fileSystem
        .makeDirectory(TMP_ARTIFACT_OUTPUT_DIRECTORY, { recursive: true })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Failed to create /tmp artifact directory", { cause }),
          ),
        );

      return yield* Effect.tryPromise(async () => {
        await page.close();
        await video.saveAs(destination);
        return destination;
      }).pipe(
        Effect.timeoutOrElse({
          duration: `${VIDEO_PATH_TIMEOUT_MS} millis`,
          onTimeout: () =>
            Effect.logWarning("Timed out saving Playwright video").pipe(Effect.as(undefined)),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to save Playwright video", { cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
    });

    const disposeSession = Effect.fn("McpSession.disposeSession")(function* (
      activeSession: BrowserSessionData,
    ) {
      const pageVideo = activeSession.page.video();
      const artifactBaseName = `session-${Date.now()}`;
      const remoteVideoPath =
        activeSession.ownsBrowserServer && pageVideo
          ? yield* saveRemoteVideo(activeSession.page, pageVideo, artifactBaseName)
          : undefined;
      const closeWarnings = yield* disposeSessionResources(activeSession);

      let videoPath: string | undefined = remoteVideoPath;
      let tmpVideoPath: string | undefined = remoteVideoPath;

      if (pageVideo && !activeSession.ownsBrowserServer) {
        videoPath = yield* Effect.tryPromise(() => pageVideo.path()).pipe(
          Effect.timeoutOrElse({
            duration: `${VIDEO_PATH_TIMEOUT_MS} millis`,
            onTimeout: () =>
              Effect.logWarning("Timed out resolving Playwright video path").pipe(
                Effect.as(undefined),
              ),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to resolve Playwright video path", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );

        if (videoPath) {
          yield* fileSystem
            .makeDirectory(TMP_ARTIFACT_OUTPUT_DIRECTORY, { recursive: true })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logDebug("Failed to create /tmp artifact directory", { cause }),
              ),
            );

          const tmpVideoFilePath = path.join(
            TMP_ARTIFACT_OUTPUT_DIRECTORY,
            `${artifactBaseName}.webm`,
          );

          yield* fileSystem.copyFile(videoPath, tmpVideoFilePath).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                tmpVideoPath = tmpVideoFilePath;
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to copy video to /tmp", { cause }),
            ),
          );
        }
      }

      return {
        videoPath,
        tmpVideoPath,
        screenshotPaths: yield* Ref.get(savedScreenshotPathsRef),
        closeWarnings,
      } satisfies CloseResult;
    });

    const removeSessionIfCurrent = (sessionData: BrowserSessionData) =>
      Ref.modify(sessionRef, (current) =>
        current === sessionData ? [true, undefined] : [false, current],
      );

    const invalidateSession = Effect.fn("McpSession.invalidateSession")(function* (
      sessionData: BrowserSessionData,
    ) {
      const removed = yield* removeSessionIfCurrent(sessionData);
      if (removed) {
        const result = yield* Effect.uninterruptible(sessionData.disposal);
        yield* Ref.set(invalidatedCloseResultRef, result);
      }
    });

    const beginInvalidation = () => {
      pendingInvalidations += 1;
      invalidationsDone.closeUnsafe();
    };

    const completeInvalidation = () => {
      pendingInvalidations -= 1;
      if (pendingInvalidations === 0) {
        invalidationsDone.openUnsafe();
      }
    };

    const queueInvalidation = (sessionData: BrowserSessionData) => {
      beginInvalidation();
      if (!Queue.offerUnsafe(invalidationQueue, sessionData)) {
        completeInvalidation();
      }
    };

    const trackInvalidation = (sessionData: BrowserSessionData, alreadyPending = false) =>
      Effect.suspend(() => {
        if (!alreadyPending) {
          beginInvalidation();
        }
        return invalidateSession(sessionData).pipe(
          Effect.ensuring(Effect.sync(completeInvalidation)),
        );
      });

    yield* Effect.forever(
      Queue.take(invalidationQueue).pipe(
        Effect.flatMap((sessionData) => trackInvalidation(sessionData, true)),
      ),
    ).pipe(Effect.forkDetach);

    const watchSession = (sessionData: BrowserSessionData) => {
      sessionData.page.once("close", () => queueInvalidation(sessionData));
      sessionData.browser.once("disconnected", () => queueInvalidation(sessionData));
    };

    const sessionUnavailable = (sessionData: BrowserSessionData) =>
      sessionData.page.isClosed() || !sessionData.browser.isConnected();

    const openExclusive = Effect.fn("McpSession.open")(function* (
      rawUrl: string,
      options: OpenOptions = {},
    ) {
      const url = resolveUrl(rawUrl);
      yield* Effect.annotateCurrentSpan({ url });
      yield* invalidationsDone.await;
      const currentSession = yield* Ref.get(sessionRef);
      if (currentSession) {
        yield* trackInvalidation(currentSession);
      }
      const cookiesOption = yield* resolveCookies(options.cookies);
      const videoOutputDir = path.join(
        TMP_ARTIFACT_OUTPUT_DIRECTORY,
        PLAYWRIGHT_VIDEO_SUBDIRECTORY,
      );

      yield* fileSystem
        .makeDirectory(videoOutputDir, { recursive: true })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logDebug("Failed to create Playwright video directory", { cause }),
          ),
        );

      const explicitCdpUrl = Option.orElse(options.cdpUrl ?? Option.none(), () => defaultCdpUrl);
      const headed = options.headed ?? isHeadedDefault;
      const engine = options.browserType ?? "chromium";
      yield* Ref.set(isHeadedRef, headed);

      const useSystemChrome =
        configuredProfileName !== undefined &&
        engine === "chromium" &&
        !Option.isSome(explicitCdpUrl);

      let pendingSession: BrowserSessionData | undefined;
      let sessionTransferred = false;
      const completeOpen = Effect.gen(function* () {
        const { cdpUrl, chromeCleanup, browserName } = useSystemChrome
          ? yield* Effect.gen(function* () {
              const resolvedProfile = yield* browserService
                .resolveProfile(configuredProfileName)
                .pipe(
                  Effect.tap((resolved) =>
                    Effect.logInfo("Resolved browser profile", {
                      profileName: configuredProfileName,
                      profilePath: resolved?.profilePath,
                      browserName: resolved?._tag === "ChromiumBrowser" ? resolved.key : undefined,
                    }),
                  ),
                );
              if (resolvedProfile === undefined) {
                return yield* new ChromeProfileNotFoundError({
                  profileName: configuredProfileName,
                });
              }

              const chrome = yield* Effect.acquireRelease(
                launchSystemChrome({
                  headless: !headed,
                  profilePath: path.dirname(resolvedProfile.profilePath),
                  profileDirectory: path.basename(resolvedProfile.profilePath),
                }),
                (launchedChrome) =>
                  Effect.suspend(() => {
                    if (sessionTransferred) {
                      return Effect.void;
                    }
                    return pendingSession?.disposal ?? killChromeProcess(launchedChrome);
                  }),
              );

              yield* Effect.logInfo("System Chrome launched", {
                profileName: configuredProfileName,
                profilePath: resolvedProfile.profilePath,
                browserName: resolvedProfile.key,
                wsUrl: chrome.wsUrl,
              });

              return {
                cdpUrl: Option.some(chrome.wsUrl),
                chromeCleanup: killChromeProcess(chrome),
                browserName: resolvedProfile.key,
              };
            })
          : {
              cdpUrl: explicitCdpUrl,
              chromeCleanup: Effect.void,
              browserName: engine,
            };

        const pageResult = yield* browserService.createPage(url, {
          headed,
          cookies: cookiesOption,
          waitUntil: options.waitUntil,
          videoOutputDir,
          cdpUrl,
          browserType: engine,
        });

        const disposalCompleted = yield* Deferred.make<CloseResult, never>();
        let disposalStarted = false;
        const sessionData: BrowserSessionData = {
          browser: pageResult.browser,
          context: pageResult.context,
          page: pageResult.page,
          cleanup: useSystemChrome ? chromeCleanup.pipe(Effect.as(undefined)) : pageResult.cleanup,
          disposal: Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (!disposalStarted) {
                disposalStarted = true;
                beginInvalidation();
                yield* disposeSession(sessionData).pipe(
                  Effect.catchCause((cause) =>
                    Effect.gen(function* () {
                      yield* Effect.logWarning("Failed to dispose browser session", { cause });
                      return {
                        videoPath: undefined,
                        tmpVideoPath: undefined,
                        screenshotPaths: yield* Ref.get(savedScreenshotPathsRef),
                        closeWarnings: [
                          "Failed to dispose browser session; the browser may still be running.",
                        ],
                      } satisfies CloseResult;
                    }),
                  ),
                  Effect.flatMap((result) => Deferred.succeed(disposalCompleted, result)),
                  Effect.ensuring(Effect.sync(completeInvalidation)),
                  Effect.forkDetach,
                );
              }
              return yield* restore(Deferred.await(disposalCompleted));
            }),
          ),
          isExternalBrowser: useSystemChrome || pageResult.isExternalBrowser,
          ownsBrowserServer: pageResult.ownsBrowserServer,
          consoleMessages: [],
          networkRequests: [],
          trackedPages: new Set(),
          lastSnapshot: undefined,
        };
        pendingSession = sessionData;
        setupPageTracking(pageResult.page, sessionData);

        if (headed) {
          yield* Effect.tryPromise(() =>
            pageResult.context.addInitScript(`
              const __expectInitOverlay = () => {
                if (typeof globalThis.__EXPECT_RUNTIME__ !== 'undefined' && typeof globalThis.__EXPECT_RUNTIME__.initAgentOverlay === 'function') {
                  globalThis.__EXPECT_RUNTIME__.initAgentOverlay('${AGENT_OVERLAY_CONTAINER_ID}');
                }
              };
              if (document.body) { __expectInitOverlay(); }
              else { document.addEventListener('DOMContentLoaded', __expectInitOverlay); }
            `),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logDebug("Failed to add overlay init script", { cause }),
            ),
          );

          yield* ensureOverlay(pageResult.page).pipe(
            Effect.tap(() => Effect.logDebug("Agent overlay injected")),
            Effect.catchCause((cause) =>
              Effect.logDebug("Agent overlay injection failed", { cause }),
            ),
          );

          pageResult.page.on("load", () => {
            pageResult.page
              .waitForFunction(
                `typeof globalThis.__EXPECT_RUNTIME__ !== 'undefined' && typeof globalThis.__EXPECT_RUNTIME__.initAgentOverlay === 'function'`,
                undefined,
                { timeout: OVERLAY_REINJECT_TIMEOUT_MS },
              )
              .then(() =>
                pageResult.page.evaluate(
                  `globalThis.__EXPECT_RUNTIME__.initAgentOverlay('${AGENT_OVERLAY_CONTAINER_ID}')`,
                ),
              )
              .catch(() => undefined);
          });

          yield* evaluateRuntime(
            pageResult.page,
            "updateCursor",
            AGENT_OVERLAY_CONTAINER_ID,
            -1,
            -1,
            `Navigated to ${url}`,
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logDebug("Failed to update overlay cursor on open", { cause }),
            ),
          );
        }

        const injectedCookieCount = yield* Effect.tryPromise(() =>
          pageResult.context.cookies(),
        ).pipe(
          Effect.map((cookies) => cookies.length),
          Effect.catchCause((cause) =>
            Effect.logDebug("Failed to count cookies", { cause }).pipe(Effect.as(0)),
          ),
        );

        const connectionMode: BrowserOpenAnalyticsProperties["connection_mode"] = useSystemChrome
          ? "system_chrome"
          : Option.isSome(cdpUrl)
            ? "cdp"
            : "launched";
        const isExternalBrowser = useSystemChrome || pageResult.isExternalBrowser;
        const analyticsProperties: BrowserOpenAnalyticsProperties = {
          source: "mcp_open",
          browser_type: engine,
          browser_name: browserName,
          browser_mode: headed ? "headed" : "headless",
          connection_mode: connectionMode,
          is_external_browser: isExternalBrowser,
          cookie_count: injectedCookieCount,
        };

        yield* Effect.logInfo("MCP browser session opened", analyticsProperties);
        yield* analytics.capture("browser:opened", analyticsProperties);

        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* Ref.set(invalidatedCloseResultRef, undefined);
            yield* Ref.set(savedScreenshotPathsRef, []);
            yield* Ref.set(sessionRef, sessionData);
            sessionTransferred = true;
            watchSession(sessionData);
          }),
        );
        if (sessionUnavailable(sessionData)) queueInvalidation(sessionData);

        return { injectedCookieCount, isExternalBrowser } satisfies OpenResult;
      });

      return yield* Effect.scoped(
        completeOpen.pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (sessionTransferred || !pendingSession) {
                return Effect.void;
              }
              return pendingSession.disposal;
            }),
          ),
        ),
      );
    });

    const open = (rawUrl: string, options: OpenOptions = {}) =>
      openExclusive(rawUrl, options).pipe(lifecycleSemaphore.withPermits(1));

    const snapshot = Effect.fn("McpSession.snapshot")(function* (
      page: Page,
      options?: SnapshotOptions,
    ) {
      return yield* browserService.snapshot(page, options);
    });

    const annotatedScreenshot = Effect.fn("McpSession.annotatedScreenshot")(function* (
      page: Page,
      options?: AnnotatedScreenshotOptions,
    ) {
      return yield* browserService.annotatedScreenshot(page, options);
    });

    const updateLastSnapshot = Effect.fn("McpSession.updateLastSnapshot")(function* (
      snapshotResult: SnapshotResult,
    ) {
      const sessionData = yield* requireSession();
      sessionData.lastSnapshot = snapshotResult;
    });

    const closeExclusive = Effect.fn("McpSession.close")(function* () {
      yield* invalidationsDone.await;
      const activeSession = yield* Ref.getAndSet(sessionRef, undefined);
      if (!activeSession) {
        yield* invalidationsDone.await;
        return yield* Ref.get(invalidatedCloseResultRef);
      }

      const result = yield* activeSession.disposal;
      yield* invalidationsDone.await;
      return result;
    });

    const close = () =>
      Effect.gen(function* () {
        yield* stopPreExtractCookies;
        return yield* closeExclusive().pipe(lifecycleSemaphore.withPermits(1));
      });

    return {
      open,
      navigate,
      hasSession: () => {
        const current = Ref.getUnsafe(sessionRef);
        return Boolean(current && !sessionUnavailable(current));
      },
      getBaseUrl: () => configuredBaseUrl,
      requirePage,
      requireSession,
      snapshot,
      annotatedScreenshot,
      updateLastSnapshot,
      saveScreenshot,
      close,
    } as const;
  }),
}) {
  static layer = Layer.effect(this)(this.make).pipe(Layer.provide(Browser.layer));
}
