import { EventEmitter } from "node:events";
import type * as nodeChildProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  callTool,
  ensureDaemon,
  printToolResult,
  stripUndefined,
  type ToolResult,
} from "../src/utils/browser-client";
import { CLI_SESSION_FILE, TMP_ARTIFACT_OUTPUT_DIRECTORY } from "@expect/browser/mcp";
import {
  DAEMON_HEALTH_TIMEOUT_MS,
  DAEMON_PLAYWRIGHT_TIMEOUT_MS,
  DAEMON_TOOL_TIMEOUT_MS,
} from "../src/constants";

const DAEMON_STARTUP_LOCK_FILE = `${CLI_SESSION_FILE}.startup.lock`;
const DAEMON_STARTUP_TIMEOUT_MS = 15_000;
const mockFetch = vi.fn();
const mockFiles = new Map<string, string>();
const mockFileMtimes = new Map<string, number>();
const aliveProcesses = new Set<number>();
const mockMkdirSync = vi.fn();
const mockSpawn = vi.fn();
const mockExecFileSync = vi.fn();
const mockReadFileSync = vi.fn((filePath: unknown) => {
  const contents = mockFiles.get(String(filePath));
  if (contents === undefined) {
    throw Object.assign(new Error("File not found"), { code: "ENOENT" });
  }
  return contents;
});
const mockWriteFileSync = vi.fn((filePath: unknown, contents: unknown, options?: unknown) => {
  const key = String(filePath);
  const exclusive =
    typeof options === "object" && options !== null && "flag" in options && options.flag === "wx";
  if (exclusive && mockFiles.has(key)) {
    throw Object.assign(new Error("File exists"), { code: "EEXIST" });
  }
  mockFiles.set(key, String(contents));
  mockFileMtimes.set(key, Date.now());
});
const mockUnlinkSync = vi.fn((filePath: unknown) => {
  const key = String(filePath);
  if (!mockFiles.delete(key)) {
    throw Object.assign(new Error("File not found"), { code: "ENOENT" });
  }
  mockFileMtimes.delete(key);
});
const mockStatSync = vi.fn((filePath: unknown) => {
  const mtimeMs = mockFileMtimes.get(String(filePath));
  if (mtimeMs === undefined) {
    throw Object.assign(new Error("File not found"), { code: "ENOENT" });
  }
  return { mtimeMs };
});
const mockRenameSync = vi.fn((oldPath: unknown, newPath: unknown) => {
  const oldKey = String(oldPath);
  const contents = mockFiles.get(oldKey);
  if (contents === undefined) {
    throw Object.assign(new Error("File not found"), { code: "ENOENT" });
  }
  const newKey = String(newPath);
  mockFiles.set(newKey, contents);
  mockFileMtimes.set(newKey, mockFileMtimes.get(oldKey) ?? Date.now());
  mockFiles.delete(oldKey);
  mockFileMtimes.delete(oldKey);
});
const mockLinkSync = vi.fn((existingPath: unknown, newPath: unknown) => {
  const existingKey = String(existingPath);
  const newKey = String(newPath);
  const contents = mockFiles.get(existingKey);
  if (contents === undefined) {
    throw Object.assign(new Error("File not found"), { code: "ENOENT" });
  }
  if (mockFiles.has(newKey)) {
    throw Object.assign(new Error("File exists"), { code: "EEXIST" });
  }
  mockFiles.set(newKey, contents);
  mockFileMtimes.set(newKey, mockFileMtimes.get(existingKey) ?? Date.now());
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const mocked = {
    mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
    writeFileSync: (...args: unknown[]) => mockWriteFileSync(args[0], args[1], args[2]),
    readFileSync: (...args: unknown[]) => mockReadFileSync(args[0]),
    unlinkSync: (...args: unknown[]) => mockUnlinkSync(args[0]),
    statSync: (...args: unknown[]) => mockStatSync(args[0]),
    renameSync: (...args: unknown[]) => mockRenameSync(args[0], args[1]),
    linkSync: (...args: unknown[]) => mockLinkSync(args[0], args[1]),
    existsSync: actual.existsSync,
  };
  return {
    ...actual,
    ...mocked,
    default: {
      ...actual,
      ...mocked,
    },
  };
});

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

class FakeChildProcess extends EventEmitter {
  readonly pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly unref = vi.fn();
  readonly kill = vi.fn((signal: NodeJS.Signals) => {
    this.signalCode = signal;
    aliveProcesses.delete(this.pid);
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  });

  constructor(pid: number) {
    super();
    this.pid = pid;
    aliveProcesses.add(pid);
  }

  asChildProcess(): nodeChildProcess.ChildProcess {
    return this as unknown as nodeChildProcess.ChildProcess;
  }
}

const writeSession = (pid: number, port: number) => {
  mockFiles.set(CLI_SESSION_FILE, JSON.stringify({ pid, port }));
};

const healthyResponse = (pid: number) => Response.json({ ok: true, pid });

const hangUntilAborted = (init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });

const headersThenStalledBody = (init?: RequestInit) =>
  ({
    ok: true,
    status: 200,
    json: () => hangUntilAborted(init),
    text: () => hangUntilAborted(init),
  }) as unknown as Response;

const getRequestPort = (input: unknown) => new URL(String(input)).port;

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (input: unknown) => {
    const session = JSON.parse(mockFiles.get(CLI_SESSION_FILE) ?? "{}");
    if (String(input).endsWith("/health")) {
      return healthyResponse(session.pid);
    }
    throw new Error(`unexpected fetch ${String(input)}`);
  });
  vi.stubGlobal("fetch", mockFetch);
  mockFiles.clear();
  mockFileMtimes.clear();
  aliveProcesses.clear();
  vi.clearAllMocks();
  mockSpawn.mockReset();
  mockExecFileSync.mockReset();
  mockExecFileSync.mockReturnValue("node /repo/apps/cli/dist/browser-daemon.js");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    if (signal === 0 && !aliveProcesses.has(pid)) {
      throw Object.assign(new Error("Process not found"), { code: "ESRCH" });
    }
    return true;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("browser-client", () => {
  describe("ensureDaemon", () => {
    it("shares one detached daemon across concurrent callers", async () => {
      const child = new FakeChildProcess(4_101);
      mockSpawn.mockImplementation(() => {
        writeSession(child.pid, 3_101);
        return child.asChildProcess();
      });

      const [first, second] = await Promise.all([ensureDaemon(), ensureDaemon()]);

      expect(first).toEqual({ pid: child.pid, port: 3_101 });
      expect(second).toEqual(first);
      expect(mockSpawn).toHaveBeenCalledOnce();
      expect(mockSpawn.mock.calls[0][0]).toBe(process.execPath);
      expect(String(mockSpawn.mock.calls[0][1][0]).endsWith("browser-daemon.js")).toBe(true);
      expect(mockSpawn.mock.calls[0][2]).toEqual({ stdio: "ignore", detached: true });
      expect(child.unref).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
    });

    it("recovers a stale lock owned by a dead process", async () => {
      mockFiles.set(DAEMON_STARTUP_LOCK_FILE, JSON.stringify({ pid: 9_999, token: "abandoned" }));
      mockFileMtimes.set(DAEMON_STARTUP_LOCK_FILE, Date.now());
      const child = new FakeChildProcess(4_102);
      mockSpawn.mockImplementation(() => {
        writeSession(child.pid, 3_102);
        return child.asChildProcess();
      });

      await expect(ensureDaemon()).resolves.toEqual({ pid: child.pid, port: 3_102 });

      expect(mockSpawn).toHaveBeenCalledOnce();
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
    });

    it("restores a fresh lock created during concurrent stale recovery", async () => {
      mockFiles.set(DAEMON_STARTUP_LOCK_FILE, JSON.stringify({ pid: 9_999, token: "abandoned" }));
      mockFileMtimes.set(DAEMON_STARTUP_LOCK_FILE, Date.now());
      const competingPid = 4_106;
      const competingLock = JSON.stringify({ pid: competingPid, token: "competitor" });
      aliveProcesses.add(competingPid);
      mockRenameSync.mockImplementationOnce((oldPath: unknown, newPath: unknown) => {
        mockFiles.set(DAEMON_STARTUP_LOCK_FILE, competingLock);
        mockFileMtimes.set(DAEMON_STARTUP_LOCK_FILE, Date.now());
        const contents = mockFiles.get(String(oldPath));
        if (contents === undefined) {
          throw Object.assign(new Error("File not found"), { code: "ENOENT" });
        }
        mockFiles.set(String(newPath), contents);
        mockFiles.delete(String(oldPath));
      });
      const writeFileSync = mockWriteFileSync.getMockImplementation();
      mockWriteFileSync.mockImplementation((filePath, contents, options) => {
        if (mockFiles.get(DAEMON_STARTUP_LOCK_FILE) === competingLock) {
          mockFiles.delete(DAEMON_STARTUP_LOCK_FILE);
          writeSession(competingPid, 3_106);
        }
        writeFileSync?.(filePath, contents, options);
      });

      await expect(ensureDaemon()).resolves.toEqual({ pid: competingPid, port: 3_106 });

      expect(mockLinkSync).toHaveBeenCalledOnce();
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockFiles.has(CLI_SESSION_FILE)).toBe(true);
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
    });

    it("preserves a moved newer lock when another contender acquires the current path", async () => {
      mockFiles.set(DAEMON_STARTUP_LOCK_FILE, JSON.stringify({ pid: 9_999, token: "abandoned" }));
      mockFileMtimes.set(DAEMON_STARTUP_LOCK_FILE, Date.now());
      const movedOwnerPid = 4_108;
      const currentOwnerPid = 4_208;
      const movedOwnerLock = JSON.stringify({ pid: movedOwnerPid, token: "moved-owner" });
      const currentOwnerLock = JSON.stringify({ pid: currentOwnerPid, token: "current-owner" });
      aliveProcesses.add(movedOwnerPid);
      aliveProcesses.add(currentOwnerPid);
      mockRenameSync.mockImplementationOnce((oldPath: unknown, newPath: unknown) => {
        mockFiles.set(DAEMON_STARTUP_LOCK_FILE, movedOwnerLock);
        mockFileMtimes.set(DAEMON_STARTUP_LOCK_FILE, Date.now());
        const contents = mockFiles.get(String(oldPath));
        if (contents === undefined) {
          throw Object.assign(new Error("File not found"), { code: "ENOENT" });
        }
        mockFiles.set(String(newPath), contents);
        mockFiles.delete(String(oldPath));
      });
      mockLinkSync.mockImplementationOnce(() => {
        mockFiles.set(DAEMON_STARTUP_LOCK_FILE, currentOwnerLock);
        mockFileMtimes.set(DAEMON_STARTUP_LOCK_FILE, Date.now());
        throw Object.assign(new Error("File exists"), { code: "EEXIST" });
      });
      const writeFileSync = mockWriteFileSync.getMockImplementation();
      mockWriteFileSync.mockImplementation((filePath, contents, options) => {
        if (mockFiles.get(DAEMON_STARTUP_LOCK_FILE) === currentOwnerLock) {
          mockFiles.delete(DAEMON_STARTUP_LOCK_FILE);
          writeSession(currentOwnerPid, 3_108);
        }
        writeFileSync?.(filePath, contents, options);
      });

      await expect(ensureDaemon()).resolves.toEqual({ pid: currentOwnerPid, port: 3_108 });

      const movedTakeoverFile = String(mockLinkSync.mock.calls[0][0]);
      expect(mockFiles.get(movedTakeoverFile)).toBe(movedOwnerLock);
      expect(mockUnlinkSync).not.toHaveBeenCalledWith(movedTakeoverFile);
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockFiles.has(CLI_SESSION_FILE)).toBe(true);
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
    });

    it("reaps a redundant child when a different live daemon is selected", async () => {
      const child = new FakeChildProcess(4_103);
      const otherDaemonPid = 4_203;
      mockSpawn.mockImplementation(() => {
        aliveProcesses.add(otherDaemonPid);
        writeSession(otherDaemonPid, 3_103);
        return child.asChildProcess();
      });

      await expect(ensureDaemon()).resolves.toEqual({ pid: otherDaemonPid, port: 3_103 });

      expect(child.kill).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("error")).toBe(0);
      expect(mockFiles.has(CLI_SESSION_FILE)).toBe(true);
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
    });

    it("reaps a real detached redundant child before resolving", async () => {
      const { spawn: realSpawn } =
        await vi.importActual<typeof nodeChildProcess>("node:child_process");
      const realChild = realSpawn(
        process.execPath,
        ["-e", "setTimeout(() => process.exit(0), 50)"],
        { stdio: "ignore", detached: true },
      );
      aliveProcesses.add(process.pid);
      mockSpawn.mockImplementation(() => {
        writeSession(process.pid, 3_107);
        return realChild;
      });

      try {
        await expect(ensureDaemon()).resolves.toEqual({ pid: process.pid, port: 3_107 });
        expect(realChild.exitCode !== null || realChild.signalCode !== null).toBe(true);
      } finally {
        if (realChild.exitCode === null && realChild.signalCode === null) {
          realChild.kill("SIGKILL");
        }
      }
    });

    it("kills and reaps the child before rejecting on startup timeout", async () => {
      vi.useFakeTimers();
      const child = new FakeChildProcess(4_104);
      mockSpawn.mockReturnValue(child.asChildProcess());

      const startup = ensureDaemon();
      const rejection = expect(startup).rejects.toThrow("Daemon failed to start within timeout");
      await vi.advanceTimersByTimeAsync(DAEMON_STARTUP_TIMEOUT_MS);
      await rejection;

      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("error")).toBe(0);
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
      expect(mockFiles.has(CLI_SESSION_FILE)).toBe(false);
    });

    it("cleans up the child and lock when startup emits an error", async () => {
      const child = new FakeChildProcess(4_105);
      mockSpawn.mockImplementation(() => {
        queueMicrotask(() => child.emit("error", new Error("spawn failed")));
        return child.asChildProcess();
      });

      await expect(ensureDaemon()).rejects.toThrow("spawn failed");

      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("error")).toBe(0);
      expect(mockFiles.has(DAEMON_STARTUP_LOCK_FILE)).toBe(false);
    });
  });

  describe("daemon health", () => {
    it("replaces a live pid whose daemon refuses health connections", async () => {
      aliveProcesses.add(5_001);
      writeSession(5_001, 3_501);
      const replacement = new FakeChildProcess(5_002);
      mockSpawn.mockImplementation(() => {
        writeSession(replacement.pid, 3_502);
        return replacement.asChildProcess();
      });
      mockFetch.mockImplementation((input: unknown) => {
        if (getRequestPort(input) === "3501") {
          return Promise.reject(new TypeError("fetch failed"));
        }
        return Promise.resolve(healthyResponse(replacement.pid));
      });

      const startup = ensureDaemon();

      expect(await startup).toEqual({ pid: replacement.pid, port: 3_502 });
      expect(mockSpawn).toHaveBeenCalledOnce();
      expect(replacement.kill).not.toHaveBeenCalled();
      expect(process.kill).toHaveBeenCalledWith(5_001, "SIGTERM");
      expect(process.kill).not.toHaveBeenCalledWith(5_001, "SIGKILL");
      expect(console.error).toHaveBeenCalledWith(
        "Replacing unresponsive daemon pid 5001; sent SIGTERM.",
      );
    });

    it("does not kill an unresponsive process with a different command", async () => {
      aliveProcesses.add(5_003);
      writeSession(5_003, 3_503);
      mockExecFileSync.mockReturnValue("node /repo/unrelated.js");
      const replacement = new FakeChildProcess(5_004);
      mockSpawn.mockImplementation(() => {
        writeSession(replacement.pid, 3_504);
        return replacement.asChildProcess();
      });
      mockFetch.mockImplementation((input: unknown) => {
        if (getRequestPort(input) === "3503") {
          return Promise.reject(new TypeError("fetch failed"));
        }
        return Promise.resolve(healthyResponse(replacement.pid));
      });

      const startup = ensureDaemon();

      expect(await startup).toEqual({ pid: replacement.pid, port: 3_504 });
      expect(process.kill).not.toHaveBeenCalledWith(5_003, "SIGTERM");
      expect(console.error).toHaveBeenCalledWith(
        "Replacing unresponsive daemon pid 5003; it may still be running (kill 5003).",
      );
    });

    it("does not replace a daemon whose health response body stalls", async () => {
      vi.useFakeTimers();
      aliveProcesses.add(5_031);
      writeSession(5_031, 3_531);
      const replacement = new FakeChildProcess(5_032);
      mockSpawn.mockImplementation(() => {
        writeSession(replacement.pid, 3_532);
        return replacement.asChildProcess();
      });
      mockFetch.mockImplementation((input: unknown, init?: RequestInit) => {
        if (getRequestPort(input) === "3531") {
          return Promise.resolve(headersThenStalledBody(init));
        }
        return Promise.resolve(healthyResponse(replacement.pid));
      });

      const startup = ensureDaemon();
      const rejection = expect(startup).rejects.toThrow("busy or unresponsive");
      await vi.advanceTimersByTimeAsync(DAEMON_HEALTH_TIMEOUT_MS);

      await rejection;
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(process.kill).not.toHaveBeenCalledWith(5_031, "SIGTERM");
    });

    it("cancels the body of a non-ok health response and replaces the daemon", async () => {
      aliveProcesses.add(5_041);
      writeSession(5_041, 3_541);
      const replacement = new FakeChildProcess(5_042);
      mockSpawn.mockImplementation(() => {
        writeSession(replacement.pid, 3_542);
        return replacement.asChildProcess();
      });
      const cancelBody = vi.fn(async () => {});
      mockFetch.mockImplementation(async (input: unknown) => {
        if (getRequestPort(input) === "3541") {
          return { ok: false, status: 503, body: { cancel: cancelBody } } as unknown as Response;
        }
        return healthyResponse(replacement.pid);
      });

      expect(await ensureDaemon()).toEqual({ pid: replacement.pid, port: 3_542 });
      expect(cancelBody).toHaveBeenCalled();
      expect(mockSpawn).toHaveBeenCalledOnce();
    });

    it("reuses a live pid whose daemon answers the health check", async () => {
      aliveProcesses.add(5_011);
      writeSession(5_011, 3_511);

      expect(await ensureDaemon()).toEqual({ pid: 5_011, port: 3_511 });
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("replaces a session whose port answers as a different pid", async () => {
      aliveProcesses.add(5_021);
      writeSession(5_021, 3_521);
      const replacement = new FakeChildProcess(5_022);
      mockSpawn.mockImplementation(() => {
        writeSession(replacement.pid, 3_522);
        return replacement.asChildProcess();
      });
      mockFetch.mockImplementation(async (input: unknown) =>
        healthyResponse(getRequestPort(input) === "3521" ? 9_999 : replacement.pid),
      );

      expect(await ensureDaemon()).toEqual({ pid: replacement.pid, port: 3_522 });
      expect(mockSpawn).toHaveBeenCalledOnce();
      expect(process.kill).not.toHaveBeenCalledWith(5_021, "SIGTERM");
    });
  });

  describe("callTool", () => {
    it("rejects with an actionable error when the daemon never answers the tool request", async () => {
      vi.useFakeTimers();
      aliveProcesses.add(6_001);
      writeSession(6_001, 3_601);
      mockFetch.mockImplementation((input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/health")) {
          return Promise.resolve(healthyResponse(6_001));
        }
        return hangUntilAborted(init);
      });

      let settled: string | undefined;
      void callTool("open", { url: "http://localhost:3000" }).then(
        () => {
          settled = "resolved";
        },
        (error: Error) => {
          settled = error.message;
        },
      );
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(DAEMON_TOOL_TIMEOUT_MS);

      expect(settled).toContain(`Tool open timed out after ${DAEMON_TOOL_TIMEOUT_MS / 1000}s`);
      expect(settled).toContain("expect close");
    });

    it("rejects with a timeout when the tool response sends headers but never finishes the body", async () => {
      vi.useFakeTimers();
      aliveProcesses.add(6_021);
      writeSession(6_021, 3_621);
      mockFetch.mockImplementation((input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/health")) {
          return Promise.resolve(healthyResponse(6_021));
        }
        return Promise.resolve(headersThenStalledBody(init));
      });

      let settled: string | undefined;
      void callTool("screenshot").then(
        () => {
          settled = "resolved";
        },
        (error: Error) => {
          settled = error.message;
        },
      );
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(DAEMON_TOOL_TIMEOUT_MS);

      expect(settled).toContain(
        `Tool screenshot timed out after ${DAEMON_TOOL_TIMEOUT_MS / 1000}s`,
      );
    });

    it("lets playwright scripts run beyond the shared tool timeout", async () => {
      vi.useFakeTimers();
      aliveProcesses.add(6_041);
      writeSession(6_041, 3_641);
      const toolResponse = Promise.withResolvers<Response>();
      mockFetch.mockImplementation((input: unknown) => {
        if (String(input).endsWith("/health")) {
          return Promise.resolve(healthyResponse(6_041));
        }
        return toolResponse.promise;
      });

      const running = callTool("playwright", { code: "return undefined" });
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(DAEMON_TOOL_TIMEOUT_MS);

      expect(mockFetch).toHaveBeenCalledWith(
        "http://127.0.0.1:3641/playwright",
        expect.objectContaining({ method: "POST" }),
      );
      toolResponse.resolve(Response.json({ content: [] }));
      await expect(running).resolves.toEqual({ content: [] });
    });

    it("bounds playwright scripts at the extended timeout", async () => {
      vi.useFakeTimers();
      aliveProcesses.add(6_051);
      writeSession(6_051, 3_651);
      mockFetch.mockImplementation((input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/health")) {
          return Promise.resolve(healthyResponse(6_051));
        }
        return hangUntilAborted(init);
      });

      let settled: string | undefined;
      void callTool("playwright", { code: "return undefined" }).then(
        () => {
          settled = "resolved";
        },
        (error: Error) => {
          settled = error.message;
        },
      );
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(DAEMON_PLAYWRIGHT_TIMEOUT_MS);

      expect(settled).toContain(
        `Tool playwright timed out after ${DAEMON_PLAYWRIGHT_TIMEOUT_MS / 1000}s`,
      );
    });

    it("keeps the daemon error body for a non-ok tool response", async () => {
      aliveProcesses.add(6_031);
      writeSession(6_031, 3_631);
      mockFetch.mockImplementation(async (input: unknown) => {
        if (String(input).endsWith("/health")) {
          return healthyResponse(6_031);
        }
        return new Response("boom", { status: 500 });
      });

      await expect(callTool("open")).rejects.toThrow("Tool open failed (500): boom");
    });

    it("rejects with an actionable error when the daemon refuses the connection", async () => {
      aliveProcesses.add(6_011);
      writeSession(6_011, 3_611);
      mockFetch.mockImplementation(async (input: unknown) => {
        if (String(input).endsWith("/health")) {
          return healthyResponse(6_011);
        }
        throw new TypeError("fetch failed");
      });

      await expect(callTool("screenshot")).rejects.toThrow(
        /Tool screenshot could not reach the browser daemon.*expect close/s,
      );
    });
  });

  describe("stripUndefined", () => {
    it("removes keys with undefined values", () => {
      expect(stripUndefined({ headed: true, cookies: undefined, url: "http://localhost" })).toEqual(
        {
          headed: true,
          url: "http://localhost",
        },
      );
    });

    it("returns an empty object when all values are undefined", () => {
      expect(stripUndefined({ a: undefined, b: undefined })).toEqual({});
    });

    it("preserves falsy non-undefined values", () => {
      expect(stripUndefined({ zero: 0, empty: "", flag: false })).toEqual({
        zero: 0,
        empty: "",
        flag: false,
      });
    });

    it("returns an empty object for empty input", () => {
      expect(stripUndefined({})).toEqual({});
    });

    it("passes through nested objects without recursion", () => {
      const nested = { inner: { a: 1 } };
      expect(stripUndefined(nested)).toEqual({ inner: { a: 1 } });
    });
  });

  describe("printToolResult", () => {
    let writtenOutput: string;

    beforeEach(() => {
      writtenOutput = "";
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
        writtenOutput += String(chunk);
        return true;
      });
    });

    it("prints text content blocks to stdout", () => {
      const result: ToolResult = {
        content: [{ type: "text", text: "Browser opened." }],
      };
      printToolResult(result);
      expect(writtenOutput).toBe("Browser opened.\n");
    });

    it("prints multiple text blocks", () => {
      const result: ToolResult = {
        content: [
          { type: "text", text: "Line 1" },
          { type: "text", text: "Line 2" },
        ],
      };
      printToolResult(result);
      expect(writtenOutput).toBe("Line 1\nLine 2\n");
    });

    it("saves image blocks to disk and prints the path", () => {
      const base64Png = Buffer.from("fake-png-data").toString("base64");
      const result: ToolResult = {
        content: [{ type: "image", data: base64Png, mimeType: "image/png" }],
      };
      printToolResult(result);

      expect(mockMkdirSync).toHaveBeenCalledWith(TMP_ARTIFACT_OUTPUT_DIRECTORY, {
        recursive: true,
      });
      expect(mockWriteFileSync).toHaveBeenCalledOnce();
      const savedPath = mockWriteFileSync.mock.calls[0][0] as string;
      expect(savedPath).toContain(TMP_ARTIFACT_OUTPUT_DIRECTORY);
      expect(savedPath).toMatch(/screenshot-\d+\.png$/);
      expect(writtenOutput).toContain("Screenshot saved:");
    });

    it("skips text blocks without text content", () => {
      const result: ToolResult = {
        content: [{ type: "text" }, { type: "text", text: "valid" }],
      };
      printToolResult(result);
      expect(writtenOutput).toBe("valid\n");
    });

    it("handles empty content array", () => {
      const result: ToolResult = { content: [] };
      printToolResult(result);
      expect(writtenOutput).toBe("");
    });

    it("ignores unknown content types", () => {
      const result: ToolResult = {
        content: [{ type: "resource" }, { type: "text", text: "ok" }],
      };
      printToolResult(result);
      expect(writtenOutput).toBe("ok\n");
    });
  });
});
