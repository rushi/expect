import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { registerProcessCleanup } from "../src/mcp/process-cleanup";
import { PROCESS_CLEANUP_TIMEOUT_MS } from "../src/mcp/constants";

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.removeAllListeners("beforeExit");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("registerProcessCleanup", () => {
  it("runs onShutdown and exits on SIGINT", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown });

    process.emit("SIGINT", "SIGINT");
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("runs onShutdown and exits on SIGTERM", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown });

    process.emit("SIGTERM", "SIGTERM");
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

    process.emit("SIGINT", "SIGINT");
    process.emit("SIGTERM", "SIGTERM");
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledTimes(1);
  });

  it("exits with an explicit failure code", async () => {
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const { shutdown } = registerProcessCleanup({ onShutdown });

    shutdown(1);
    await flushAsync();

    expect(exitMock).toHaveBeenCalledWith(1);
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

  it.each(["end", "close"])("runs cleanup and exits on stdin %s", async (event) => {
    const input = new PassThrough();
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown, input });

    input.emit(event);
    input.emit("end");
    input.emit("close");
    await flushAsync();

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledTimes(1);
  });

  it("ignores the errored stdin close argument and exits successfully", async () => {
    const input = new PassThrough();
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    registerProcessCleanup({ onShutdown, input });

    input.emit("close", true);
    await flushAsync();

    expect(exitMock).toHaveBeenCalledWith(0);
  });

  it("forces exit when cleanup hangs past the shutdown deadline", async () => {
    vi.useFakeTimers();
    const { promise } = Promise.withResolvers<void>();
    const onShutdown = vi.fn(() => promise);
    const exitMock = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const { shutdown } = registerProcessCleanup({ onShutdown });

    shutdown();
    await vi.advanceTimersByTimeAsync(PROCESS_CLEANUP_TIMEOUT_MS);

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(exitMock).toHaveBeenCalledWith(0);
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
