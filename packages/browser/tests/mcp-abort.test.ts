import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, ManagedRuntime } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { McpSession } from "../src/mcp/mcp-session";
import { OverlayController } from "../src/mcp/overlay-controller";
import { createBrowserMcpServer } from "../src/mcp/server";

interface CloseToolHandler {
  readonly handler: (
    args: Record<string, never>,
    extra: { signal: AbortSignal },
  ) => Promise<unknown>;
}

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
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        Layer.succeed(McpSession, session as never),
        Layer.succeed(OverlayController, {} as never),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    );
    const { tools } = createBrowserMcpServer(runtime);
    const closeTool = tools.close as unknown as CloseToolHandler;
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
});
