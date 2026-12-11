import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const shutdownMock = vi.hoisted(() => vi.fn());
const registerProcessCleanupMock = vi.hoisted(() => vi.fn());
const startBrowserMcpServerMock = vi.hoisted(() => vi.fn());

vi.mock("../src/mcp/process-cleanup", () => ({
  registerProcessCleanup: registerProcessCleanupMock,
}));

vi.mock("../src/mcp/server", () => ({
  startBrowserMcpServer: startBrowserMcpServerMock,
}));

vi.mock("../src/mcp/runtime", () => ({
  McpRuntime: { runPromise: vi.fn() },
}));

vi.mock("../src/mcp/mcp-session", () => ({
  McpSession: {},
}));

const flushAsync = () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

describe("stdio MCP startup", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    registerProcessCleanupMock.mockReturnValue({ shutdown: shutdownMock });
  });

  it("registers stdin cleanup and protocol close independently", async () => {
    const server = { server: {} };
    startBrowserMcpServerMock.mockResolvedValue(server);

    await import("../src/mcp/start");
    await flushAsync();

    expect(registerProcessCleanupMock).toHaveBeenCalledWith(
      expect.objectContaining({ input: process.stdin }),
    );
    expect(server.server).toHaveProperty("onclose", shutdownMock);
  });

  it("reports startup failures and runs shutdown", async () => {
    startBrowserMcpServerMock.mockRejectedValue(new Error("stdio unavailable"));
    const stderrMock = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await import("../src/mcp/start");
    await flushAsync();

    expect(stderrMock).toHaveBeenCalledWith(
      "Failed to start browser MCP server: stdio unavailable\n",
    );
    expect(shutdownMock).toHaveBeenCalledWith(1);
    stderrMock.mockRestore();
  });
});
