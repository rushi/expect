import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { renderApp } from "../src/program";

const { flushSessionMock, renderMock, trackSessionStartedMock, unmountMock } = vi.hoisted(() => ({
  flushSessionMock: vi.fn(),
  renderMock: vi.fn(),
  trackSessionStartedMock: vi.fn(),
  unmountMock: vi.fn(),
}));

vi.mock("ink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ink")>()),
  render: renderMock,
}));

vi.mock("../src/utils/session-analytics", () => ({
  flushSession: flushSessionMock,
  trackSessionStarted: trackSessionStartedMock,
}));

vi.mock("../src/utils/clear-ink-display", () => ({ setInkInstance: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("renderApp", () => {
  it("unmounts on SIGINT and exits naturally with the signal status", async () => {
    const previousExitCode = process.exitCode;
    let finishExit = () => {};
    unmountMock.mockImplementation(() => finishExit());
    renderMock.mockReturnValue({
      unmount: unmountMock,
      waitUntilExit: () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        finishExit = resolve;
        return promise;
      },
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const onSpy = vi.spyOn(process, "on");
    const onceSpy = vi.spyOn(process, "once");

    try {
      const rendering = renderApp("claude");
      await vi.waitFor(() => expect(renderMock).toHaveBeenCalledOnce());
      const sigintCall = onceSpy.mock.calls.find(([event]) => event === "SIGINT");
      expect(sigintCall).toBeDefined();
      sigintCall?.[1]();
      await rendering;

      expect(unmountMock).toHaveBeenCalledOnce();
      expect(flushSessionMock).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(130);
    } finally {
      process.exitCode = previousExitCode;
      for (const [event, listener] of onSpy.mock.calls) {
        if (event === "exit") process.removeListener(event, listener);
      }
    }
  });
});
