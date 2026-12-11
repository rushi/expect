import { EventEmitter, once } from "node:events";
import type * as nodeChildProcess from "node:child_process";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { runMcpSubcommand } from "../src/utils/mcp-subcommand";

const CLI_BIN = path.resolve(__dirname, "../dist/index.js");
const BUILT_MCP_TEST_TIMEOUT_MS = 10_000;
const mockSpawn = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

class FakeMcpChild extends EventEmitter {
  readonly kill = vi.fn(() => true);

  asChildProcess(): nodeChildProcess.ChildProcess {
    return this as unknown as nodeChildProcess.ChildProcess;
  }
}

let child: FakeMcpChild;

beforeEach(() => {
  child = new FakeMcpChild();
  mockSpawn.mockReset();
  mockSpawn.mockReturnValue(child.asChildProcess());
});

describe("mcp subcommand", () => {
  it("runs one MCP child with inherited stdio and propagates its exit code", async () => {
    const running = runMcpSubcommand();

    expect(mockSpawn).toHaveBeenCalledOnce();
    expect(mockSpawn.mock.calls[0][0]).toBe(process.execPath);
    expect(String(mockSpawn.mock.calls[0][1][0]).endsWith("browser-mcp.js")).toBe(true);
    expect(mockSpawn.mock.calls[0][2]).toEqual({
      stdio: "inherit",
      detached: process.platform !== "win32",
    });

    child.emit("exit", 7, null);

    await expect(running).resolves.toBe(7);
  });

  it.each([
    { signal: "SIGINT" as const, exitCode: 130 },
    { signal: "SIGTERM" as const, exitCode: 143 },
  ])(
    "forwards $signal, awaits exit, and removes signal listeners",
    async ({ signal, exitCode }) => {
      const initialSigintListeners = process.listenerCount("SIGINT");
      const initialSigtermListeners = process.listenerCount("SIGTERM");
      const running = runMcpSubcommand();

      process.emit(signal);

      expect(child.kill).toHaveBeenCalledOnce();
      expect(child.kill).toHaveBeenCalledWith(signal);
      expect(process.listenerCount("SIGINT")).toBe(initialSigintListeners + 1);
      expect(process.listenerCount("SIGTERM")).toBe(initialSigtermListeners + 1);

      child.emit("exit", null, signal);

      await expect(running).resolves.toBe(exitCode);
      expect(process.listenerCount("SIGINT")).toBe(initialSigintListeners);
      expect(process.listenerCount("SIGTERM")).toBe(initialSigtermListeners);
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("error")).toBe(0);
    },
  );

  it("removes lifecycle listeners when the MCP child errors", async () => {
    const initialSigintListeners = process.listenerCount("SIGINT");
    const initialSigtermListeners = process.listenerCount("SIGTERM");
    const running = runMcpSubcommand();

    child.emit("error", new Error("spawn failed"));

    await expect(running).rejects.toThrow("spawn failed");
    expect(process.listenerCount("SIGINT")).toBe(initialSigintListeners);
    expect(process.listenerCount("SIGTERM")).toBe(initialSigtermListeners);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
  });

  it(
    "built CLI loads the colocated MCP and exits through forwarded SIGTERM",
    async () => {
      const { spawn: realSpawn } =
        await vi.importActual<typeof nodeChildProcess>("node:child_process");
      const mcp = realSpawn(process.execPath, [CLI_BIN, "mcp"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stderr = "";
      let stdout = "";
      mcp.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      try {
        const initialized = new Promise<void>((resolve, reject) => {
          mcp.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
            if (stdout.includes('"id":1')) {
              resolve();
            }
          });
          mcp.once("error", reject);
          mcp.once("exit", (code, signal) => {
            reject(new Error(`MCP exited before initialize (${code ?? signal}): ${stderr}`));
          });
        });
        const initializeRequest = {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "expect-cli-test", version: "0.0.0" },
          },
        };
        mcp.stdin?.write(`${JSON.stringify(initializeRequest)}\n`);
        await initialized;

        const exited = once(mcp, "exit");
        mcp.kill("SIGTERM");
        const [exitCode, signal] = await exited;

        expect(exitCode).toBe(0);
        expect(signal).toBeNull();
        expect(stderr).not.toContain("Cannot find module");
        expect(stderr).not.toContain("MODULE_NOT_FOUND");
      } finally {
        if (mcp.exitCode === null && mcp.signalCode === null) {
          const exited = once(mcp, "exit");
          mcp.kill("SIGKILL");
          await exited;
        }
      }
    },
    BUILT_MCP_TEST_TIMEOUT_MS,
  );
});
