import { Effect } from "effect";
import { McpSession } from "./mcp-session";
import { McpRuntime } from "./runtime";
import { registerProcessCleanup } from "./process-cleanup";
import { startBrowserMcpServer } from "./server";

const closeSession = Effect.gen(function* () {
  const session = yield* McpSession;
  yield* session.close();
});

const { shutdown } = registerProcessCleanup({
  onShutdown: () => McpRuntime.runPromise(closeSession),
  input: process.stdin,
});

void startBrowserMcpServer(McpRuntime)
  .then((server) => {
    // HACK: parent (ACP adapter) dying abnormally (crash, SIGKILL, OOM) sends no signal,
    // stdin EOF and client protocol close are the only reliable orphan-detection signals.
    server.server.onclose = shutdown;
  })
  .catch((cause: unknown) => {
    const message = `Failed to start browser MCP server: ${cause instanceof Error ? cause.message : String(cause)}\n`;
    process.stderr.write(message);
    shutdown(1);
  });
