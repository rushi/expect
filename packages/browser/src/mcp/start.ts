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
});

void startBrowserMcpServer(McpRuntime).then((server) => {
  // HACK: parent (ACP adapter) dying abnormally (crash, SIGKILL, OOM) sends no signal —
  // the transport's onclose (stdin EOF or client protocol close) is the only reliable
  // orphan-detection signal for a stdio MCP server.
  server.server.onclose = shutdown;
});
