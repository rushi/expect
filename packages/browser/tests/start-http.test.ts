import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const writtenSessions = vi.hoisted(() => [] as string[]);
const createdServers = vi.hoisted(() => [] as unknown[]);
const openHandler = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const mocked = {
    writeFileSync: (_path: unknown, contents: unknown) => {
      writtenSessions.push(String(contents));
    },
    readFileSync: () => {
      throw Object.assign(new Error("File not found"), { code: "ENOENT" });
    },
    unlinkSync: () => {},
  };
  return { ...actual, ...mocked, default: { ...actual, ...mocked } };
});

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  const createServer = (...args: Parameters<typeof actual.createServer>) => {
    const server = actual.createServer(...args);
    createdServers.push(server);
    return server;
  };
  return { ...actual, createServer, default: { ...actual, createServer } };
});

vi.mock("../src/mcp/process-cleanup", () => ({
  registerProcessCleanup: vi.fn(),
}));

vi.mock("../src/mcp/server", () => ({
  createBrowserMcpServer: () => ({ tools: { open: { handler: openHandler } } }),
}));

vi.mock("../src/mcp/runtime", () => ({
  McpRuntime: { runPromise: vi.fn() },
}));

vi.mock("../src/mcp/mcp-session", () => ({
  McpSession: {},
}));

const waitForPort = async (): Promise<number> => {
  await vi.waitFor(() => expect(writtenSessions).toHaveLength(1));
  return JSON.parse(writtenSessions[0]).port;
};

describe("browser daemon HTTP server", () => {
  let port: number;

  beforeAll(async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await import("../src/mcp/start-http");
    port = await waitForPort();
  });

  afterAll(() => {
    for (const server of createdServers) {
      (server as http.Server).close();
    }
    vi.restoreAllMocks();
  });

  it("answers GET /health with its own pid", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, pid: process.pid });
  });

  it("still rejects non-POST requests to tool routes", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/open`);

    expect(response.status).toBe(405);
  });

  it("aborts the handler signal when the client disconnects mid-request", async () => {
    const handlerStarted = Promise.withResolvers<AbortSignal>();
    const handlerAborted = Promise.withResolvers<void>();
    openHandler.mockImplementationOnce(
      async (_args: unknown, { signal }: { signal: AbortSignal }) => {
        handlerStarted.resolve(signal);
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        handlerAborted.resolve();
        return { content: [] };
      },
    );
    const clientAbort = new AbortController();

    const request = fetch(`http://127.0.0.1:${port}/open`, {
      method: "POST",
      body: "{}",
      signal: clientAbort.signal,
    }).catch(() => undefined);
    const signal = await handlerStarted.promise;
    expect(signal.aborted).toBe(false);
    clientAbort.abort();
    await handlerAborted.promise;
    await request;

    expect(signal.aborted).toBe(true);
  });

  it("does not abort the handler signal for a normally completed request", async () => {
    let handlerSignal: AbortSignal | undefined;
    openHandler.mockImplementationOnce(
      async (_args: unknown, { signal }: { signal: AbortSignal }) => {
        handlerSignal = signal;
        return { content: [] };
      },
    );

    const response = await fetch(`http://127.0.0.1:${port}/open`, { method: "POST", body: "{}" });
    await response.json();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(handlerSignal?.aborted).toBe(false);
  });

  it("still rejects unknown tools", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/nope`, { method: "POST" });

    expect(response.status).toBe(404);
  });
});
