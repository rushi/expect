import { EventEmitter } from "node:events";
import { beforeEach, afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ChildProcess } from "node:child_process";

const {
  platformMock,
  existsSyncMock,
  readFileSyncMock,
  rmSyncMock,
  rmMock,
  whichSyncMock,
  spawnMock,
} = vi.hoisted(() => ({
  platformMock: vi.fn(),
  existsSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  rmSyncMock: vi.fn(),
  rmMock: vi.fn(),
  whichSyncMock: vi.fn(),
  spawnMock: vi.fn(),
}));

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return { ...original, platform: platformMock };
});

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync: existsSyncMock,
    readFileSync: readFileSyncMock,
    rmSync: rmSyncMock,
    promises: { ...original.promises, rm: rmMock },
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: spawnMock };
});

vi.mock("which", () => ({
  default: { sync: whichSyncMock },
}));

import { Effect, Fiber } from "effect";
import { findSystemChrome, killChromeProcess, launchSystemChrome } from "../src/chrome-launcher";
import { ChromeNotFoundError } from "../src/errors";
import { CHROME_GRACEFUL_EXIT_TIMEOUT_MS } from "../src/constants";

const createChromeChild = (killMock = vi.fn()) => {
  const child = Object.assign(new EventEmitter(), {
    pid: 12_345,
    exitCode: null,
    signalCode: null,
    kill: killMock,
  }) as unknown as ChildProcess;
  const chrome = {
    process: child,
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
    userDataDir: "/tmp/expect-chrome-abc123",
    tempUserDataDir: "/tmp/expect-chrome-abc123",
  };
  return { child, killMock, chrome };
};

const exitChrome = (child: ChildProcess) => {
  Object.assign(child, { exitCode: 0 });
  child.emit("exit", 0);
};

describe("findSystemChrome", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    existsSyncMock.mockReturnValue(false);
    whichSyncMock.mockReturnValue(null);
  });

  it("finds Google Chrome on macOS", async () => {
    platformMock.mockReturnValue("darwin");
    existsSyncMock.mockImplementation(
      (filePath: string) =>
        filePath === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );

    const result = await Effect.runPromise(findSystemChrome());

    expect(result).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  });

  it("returns first available browser on macOS", async () => {
    platformMock.mockReturnValue("darwin");
    existsSyncMock.mockImplementation(
      (filePath: string) =>
        filePath === "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    );

    const result = await Effect.runPromise(findSystemChrome());

    expect(result).toBe("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
  });

  it("finds Chrome on Linux via which", async () => {
    platformMock.mockReturnValue("linux");
    whichSyncMock.mockImplementation((name: string) =>
      name === "google-chrome" ? "/usr/bin/google-chrome" : null,
    );

    const result = await Effect.runPromise(findSystemChrome());

    expect(result).toBe("/usr/bin/google-chrome");
    expect(whichSyncMock).toHaveBeenCalledWith("google-chrome", { nothrow: true });
  });

  it("tries candidates in priority order on Linux", async () => {
    platformMock.mockReturnValue("linux");
    whichSyncMock.mockImplementation((name: string) =>
      name === "chromium" ? "/usr/bin/chromium" : null,
    );

    const result = await Effect.runPromise(findSystemChrome());

    expect(result).toBe("/usr/bin/chromium");
    expect(whichSyncMock).toHaveBeenNthCalledWith(1, "google-chrome", { nothrow: true });
    expect(whichSyncMock).toHaveBeenNthCalledWith(2, "google-chrome-stable", { nothrow: true });
    expect(whichSyncMock).toHaveBeenNthCalledWith(3, "chromium-browser", { nothrow: true });
    expect(whichSyncMock).toHaveBeenNthCalledWith(4, "chromium", { nothrow: true });
  });

  it("fails with ChromeNotFoundError when no browser is found on macOS", async () => {
    platformMock.mockReturnValue("darwin");

    const error = await Effect.runPromise(Effect.flip(findSystemChrome()));

    expect(error).toBeInstanceOf(ChromeNotFoundError);
  });

  it("fails with ChromeNotFoundError when no browser is found on Linux", async () => {
    platformMock.mockReturnValue("linux");

    const error = await Effect.runPromise(Effect.flip(findSystemChrome()));

    expect(error).toBeInstanceOf(ChromeNotFoundError);
  });

  it("fails with ChromeNotFoundError on unsupported platform", async () => {
    platformMock.mockReturnValue("freebsd");

    const error = await Effect.runPromise(Effect.flip(findSystemChrome()));

    expect(error).toBeInstanceOf(ChromeNotFoundError);
  });
});

describe("killChromeProcess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for exit before removing the temp dir", async () => {
    const { child, killMock, chrome } = createChromeChild();
    const cleanup = Effect.runPromise(killChromeProcess(chrome));

    await vi.waitFor(() => expect(killMock).toHaveBeenCalledWith("SIGTERM"));
    expect(rmSyncMock).not.toHaveBeenCalled();
    exitChrome(child);
    await cleanup;

    expect(rmSyncMock).toHaveBeenCalledWith("/tmp/expect-chrome-abc123", {
      recursive: true,
      force: true,
    });
  });

  it("escalates to SIGKILL and awaits the final exit", async () => {
    vi.useFakeTimers();
    const { child, killMock, chrome } = createChromeChild();
    const cleanup = Effect.runPromise(killChromeProcess(chrome));

    await vi.advanceTimersByTimeAsync(CHROME_GRACEFUL_EXIT_TIMEOUT_MS);
    expect(killMock).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(killMock).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(rmSyncMock).not.toHaveBeenCalled();
    exitChrome(child);
    await cleanup;
    expect(rmSyncMock).toHaveBeenCalledOnce();
  });

  it("does not signal or wait for an exited process", async () => {
    const { child, killMock, chrome } = createChromeChild();
    Object.assign(child, { exitCode: 0 });
    await Effect.runPromise(
      killChromeProcess({
        ...chrome,
        userDataDir: "/home/user/.config/google-chrome",
        tempUserDataDir: undefined,
      }),
    );

    expect(killMock).not.toHaveBeenCalled();
    expect(rmSyncMock).not.toHaveBeenCalled();
  });

  it("still awaits exit and removes the temp dir when process.kill throws", async () => {
    const killMock = vi.fn(() => {
      throw new Error("No such process");
    });
    const { child, chrome } = createChromeChild(killMock);
    const cleanup = Effect.runPromise(killChromeProcess(chrome));
    await vi.waitFor(() => expect(killMock).toHaveBeenCalledOnce());
    exitChrome(child);
    await cleanup;

    expect(rmSyncMock).toHaveBeenCalledOnce();
  });

  it("continues gracefully when rmSync throws", async () => {
    const { child, killMock, chrome } = createChromeChild();
    rmSyncMock.mockImplementation(() => {
      throw new Error("EPERM");
    });
    const cleanup = Effect.runPromise(killChromeProcess(chrome));
    await vi.waitFor(() => expect(killMock).toHaveBeenCalledOnce());
    exitChrome(child);
    await cleanup;

    expect(rmSyncMock).toHaveBeenCalledOnce();
  });
});

describe("launchSystemChrome cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformMock.mockReturnValue("darwin");
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockImplementation(() => {
      throw new Error("DevToolsActivePort not written");
    });
    rmMock.mockResolvedValue(undefined);
  });

  it("kills Chrome and awaits exit when CDP discovery is interrupted", async () => {
    const { child, killMock } = createChromeChild();
    spawnMock.mockReturnValue(child);
    const launchFiber = Effect.runFork(
      launchSystemChrome({ headless: true, profilePath: "/tmp/chrome-profile" }),
    );
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());

    const interruption = Effect.runPromise(Fiber.interrupt(launchFiber));
    await vi.waitFor(() => expect(killMock).toHaveBeenCalledWith("SIGTERM"));
    exitChrome(child);
    await interruption;

    expect(killMock).toHaveBeenCalledOnce();
  });
});
