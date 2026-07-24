import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { registerProcessCleanup } from "../src/mcp/process-cleanup";

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("beforeExit");
  vi.restoreAllMocks();
});

describe("registerProcessCleanup", () => {
  it("runs onShutdown and exits on SIGINT", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown });

    process.emit("SIGINT");
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("runs onShutdown and exits on SIGTERM", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown });

    process.emit("SIGTERM");
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("runs onShutdown on beforeExit without forcing an exit", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown });

    process.emit("beforeExit", 0);
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).not.toHaveBeenCalled();
  });

  it("only runs onShutdown once when SIGINT and SIGTERM both fire", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown });

    process.emit("SIGINT");
    process.emit("SIGTERM");
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledTimes(1);
  });

  it("returned shutdown() handle is idempotent across repeated calls", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const { shutdown } = registerProcessCleanup({ onShutdown });

    shutdown();
    shutdown();
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledTimes(1);
  });

  it("does not re-run onShutdown from beforeExit after shutdown() already ran", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const { shutdown } = registerProcessCleanup({ onShutdown });

    shutdown();
    await flushAsync();
    process.emit("beforeExit", 0);
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
  });
});
