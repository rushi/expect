import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, ManagedRuntime } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { McpSession } from "../src/mcp/mcp-session";
import { OverlayController } from "../src/mcp/overlay-controller";
import { createBrowserMcpServer } from "../src/mcp/server";

interface ToolHandler<Args> {
  readonly handler: (args: Args, extra: { signal: AbortSignal }) => Promise<unknown>;
}

const makeRuntime = (session: typeof McpSession.Service) =>
  ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(McpSession, session),
      Layer.succeed(OverlayController, {
        positionCursorForCode: () => Effect.void,
        logAction: () => Effect.void,
        updateLabel: () => Effect.void,
      } as never),
    ).pipe(Layer.provideMerge(NodeServices.layer)),
  );

describe("MCP tool abort propagation", () => {
  it("interrupts the Effect work of a tool when its signal aborts and runs no late side effect", async () => {
    const closeStarted = Promise.withResolvers<void>();
    const closeInterrupted = Promise.withResolvers<void>();
    const lateSideEffect = vi.fn();
    const session = {
      hasSession: () => false,
      close: () =>
        Effect.gen(function* () {
          closeStarted.resolve();
          yield* Effect.sleep("1 hour");
          yield* Effect.sync(lateSideEffect);
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => closeInterrupted.resolve()))),
    };
    const runtime = makeRuntime(session as typeof McpSession.Service);
    const { tools } = createBrowserMcpServer(runtime);
    const closeTool = tools.close as unknown as ToolHandler<Record<string, never>>;
    const abortController = new AbortController();

    const running = closeTool
      .handler({}, { signal: abortController.signal })
      .catch(() => undefined);
    await closeStarted.promise;
    abortController.abort();
    await closeInterrupted.promise;
    await running;

    expect(lateSideEffect).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it("lets playwright finish after the client aborts because arbitrary code is not cancellable", async () => {
    const session = {
      requireSession: () =>
        Effect.succeed({
          page: {},
          context: {},
          browser: {},
          lastSnapshot: undefined,
        }),
    };
    const runtime = makeRuntime(session as typeof McpSession.Service);
    const { tools } = createBrowserMcpServer(runtime);
    const playwrightTool = tools.playwright as unknown as ToolHandler<{ code: string }>;
    const abortController = new AbortController();

    const running = playwrightTool.handler(
      { code: "return 'finished';" },
      { signal: abortController.signal },
    );
    abortController.abort();

    expect(JSON.stringify(await running)).toContain("finished");
    await runtime.dispose();
  });

  it("lets a new open finish session creation after the client aborts", async () => {
    const openStarted = Promise.withResolvers<void>();
    const openFinished = Promise.withResolvers<void>();
    const openInterrupted = vi.fn();
    const session = {
      hasSession: () => false,
      open: () =>
        Effect.gen(function* () {
          openStarted.resolve();
          yield* Effect.sleep("5 millis");
          openFinished.resolve();
          return { isExternalBrowser: false, injectedCookieCount: 0 };
        }).pipe(Effect.onInterrupt(() => Effect.sync(openInterrupted))),
    };
    const runtime = makeRuntime(session as typeof McpSession.Service);
    const { tools } = createBrowserMcpServer(runtime);
    const openTool = tools.open as unknown as ToolHandler<{ url: string }>;
    const abortController = new AbortController();

    const running = openTool
      .handler({ url: "https://example.com" }, { signal: abortController.signal })
      .catch(() => undefined);
    await openStarted.promise;
    abortController.abort();
    await running;
    await openFinished.promise;

    expect(openInterrupted).not.toHaveBeenCalled();
    await runtime.dispose();
  });
});
