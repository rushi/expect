import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  Cause,
  Config,
  Duration,
  Effect,
  Exit,
  FiberMap,
  FileSystem,
  Filter,
  Layer,
  Match,
  Option,
  Predicate,
  Queue,
  Ref,
  Schema,
  Scope,
  ServiceMap,
  Stream,
  String as Str,
} from "effect";
import {
  AcpConfigOption,
  AcpConfigOptionUpdate,
  AcpSessionUpdate,
  AgentProvider,
} from "@expect/shared/models";
import { hasStringMessage } from "@expect/shared/utils";
import { detectLaunchedFrom } from "@expect/shared/launched-from";
import { buildSessionMeta } from "./build-session-meta";

import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as NodeServices from "@effect/platform-node/NodeServices";

export const SessionId = Schema.String.pipe(Schema.brand("SessionId"));
export type SessionId = typeof SessionId.Type;

export interface SessionConfiguration {
  readonly cwd: string;
  readonly mcpEnv?: ReadonlyArray<{ name: string; value: string }>;
  readonly systemPrompt?: Option.Option<string>;
  readonly includeBrowserMcp?: boolean;
}

const ACP_STREAM_INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
const ACP_AUTH_CHECK_TIMEOUT = "10 seconds" as const;
const ACP_ADAPTER_FORCE_KILL_AFTER = "5 seconds" as const;
const ACP_SESSION_CLOSE_TIMEOUT = "2 seconds" as const;

const extractErrorDetails = (error: unknown): string => {
  if (!Predicate.isObject(error)) return "";
  if (!Predicate.isObject(error["data"])) return "";
  const details = error["data"]["details"];
  return typeof details === "string" ? details : "";
};

export class AcpStreamError extends Schema.ErrorClass<AcpStreamError>("AcpStreamError")({
  _tag: Schema.tag("AcpStreamError"),
  cause: Schema.Unknown,
}) {
  displayName = `An unexpected error occurred while streaming`;
  message = `Streaming failed: ${this.cause}`;
}

export class AcpProviderNotInstalledError extends Schema.ErrorClass<AcpProviderNotInstalledError>(
  "AcpProviderNotInstalledError",
)({
  _tag: Schema.tag("AcpProviderNotInstalledError"),
  provider: AgentProvider,
}) {
  displayName = `${Str.capitalize(this.provider)} is not installed`;
  message = Match.value(this.provider).pipe(
    Match.when(
      "claude",
      () =>
        "Claude Code is not installed. Install it from https://code.claude.com/docs/en/overview#native-install-recommended, or use codex agent with `expect -a codex`.",
    ),
    Match.when(
      "codex",
      () =>
        "Codex CLI is not installed. Install it with `npm install -g @openai/codex`, or use Claude Code by removing the `--agent codex` option.",
    ),
    Match.when(
      "copilot",
      () =>
        "GitHub Copilot CLI is not installed. Install it with `npm install -g @github/copilot`, or use Claude Code with `expect -a claude`.",
    ),
    Match.when(
      "gemini",
      () =>
        "Gemini CLI is not installed. Install it with `npm install -g @google/gemini-cli`, or use Claude Code with `expect -a claude`.",
    ),
    Match.when(
      "cursor",
      () =>
        "Cursor agent CLI is not installed. Install it from https://cursor.com/docs/cli/acp, or use Claude Code with `expect -a claude`.",
    ),
    Match.when(
      "opencode",
      () =>
        "OpenCode is not installed. Install it with `npm install -g opencode-ai`, or use Claude Code with `expect -a claude`.",
    ),
    Match.when(
      "droid",
      () =>
        "Factory Droid is not installed. Install it with `npm install -g droid`, or use Claude Code with `expect -a claude`.",
    ),
    Match.when(
      "pi",
      () =>
        "Pi is not installed. Install it with `npm install -g @mariozechner/pi-coding-agent`, or use Claude Code with `expect -a claude`.",
    ),
    Match.orElse(
      () => "Your coding agent CLI is not installed. Please install it and then re-run expect.",
    ),
  );
}

export class AcpProviderUnauthenticatedError extends Schema.ErrorClass<AcpProviderUnauthenticatedError>(
  "AcpProviderUnauthenticatedError",
)({
  _tag: Schema.tag("AcpProviderUnauthenticatedError"),
  provider: AgentProvider,
}) {
  displayName = `Your ${this.provider} agent is not authenticated`;
  message = Match.value(this.provider).pipe(
    Match.when("claude", () => "Please log in using `claude login`, and then re-run expect."),
    Match.when("codex", () => "Please log in using `codex login`, and then re-run expect."),
    Match.when("copilot", () => "Please log in using `gh auth login`, and then re-run expect."),
    Match.when("gemini", () => "Please log in using `gemini auth login`, and then re-run expect."),
    Match.when("cursor", () => "Please log in using `agent login`, and then re-run expect."),
    Match.when(
      "opencode",
      () => "Please log in using `opencode auth login`, and then re-run expect.",
    ),
    Match.when(
      "droid",
      () =>
        "Please set the FACTORY_API_KEY environment variable (get one at app.factory.ai/settings/api-keys), and then re-run expect.",
    ),
    Match.orElse(() => "Please sign in to your coding agent, and then re-run expect."),
  );
}

export class AcpProviderUsageLimitError extends Schema.ErrorClass<AcpProviderUsageLimitError>(
  "AcpProviderUsageLimitError",
)({
  _tag: Schema.tag("AcpProviderUsageLimitError"),
  provider: AgentProvider,
}) {
  displayName = `Your ${this.provider} agent has exceeded its usage limits`;
  message = `Usage limits exceeded for ${this.provider}. Please check your plan and billing.`;
}

export class AcpSessionCreateError extends Schema.ErrorClass<AcpSessionCreateError>(
  "AcpSessionCreateError",
)({
  _tag: Schema.tag("AcpSessionCreateError"),
  cause: Schema.Unknown,
}) {
  displayName = `Creating a chat session failed`;
  message = `Creating session failed: ${hasStringMessage(this.cause) ? this.cause.message : String(this.cause)}`;
}

export class AcpConnectionInitError extends Schema.ErrorClass<AcpConnectionInitError>(
  "AcpConnectionInitError",
)({
  _tag: Schema.tag("AcpConnectionInitError"),
  cause: Schema.Unknown,
}) {
  message = `Init connection failed: ${this.cause}`;
}

export class AcpAdapterNotFoundError extends Schema.ErrorClass<AcpAdapterNotFoundError>(
  "AcpAdapterNotFoundError",
)({
  _tag: Schema.tag("AcpAdapterNotFoundError"),
  packageName: Schema.String,
  cause: Schema.Unknown,
}) {
  message = `ACP adapter not found: ${this.packageName}. Error: ${Cause.pretty(
    Cause.fail(this.cause),
  )}`;
}

type SessionQueueError =
  | Cause.Done
  | AcpStreamError
  | AcpProviderUnauthenticatedError
  | AcpProviderUsageLimitError;

const makeRequire = () =>
  createRequire(typeof __filename !== "undefined" ? __filename : import.meta.url);

const resolvePackageDir = (require: NodeRequire, packageName: string): string => {
  try {
    return path.dirname(require.resolve(`${packageName}/package.json`));
  } catch {
    const paths = require.resolve.paths(packageName) ?? [];
    for (const searchPath of paths) {
      const candidate = path.join(searchPath, packageName);
      try {
        const content = JSON.parse(fs.readFileSync(path.join(candidate, "package.json"), "utf-8"));
        if (content.name === packageName) return candidate;
      } catch {}
    }
    throw new Error(`Cannot find package root for ${packageName}`);
  }
};

const resolvePackageBin = (packageName: string): string => {
  const require = makeRequire();
  const packageDir = resolvePackageDir(require, packageName);
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf-8"));

  if (typeof packageJson.bin === "string") {
    return path.join(packageDir, packageJson.bin);
  }
  if (typeof packageJson.bin === "object" && packageJson.bin !== null) {
    const firstBinPath = String(Object.values(packageJson.bin)[0]);
    return path.join(packageDir, firstBinPath);
  }
  if (packageJson.main) {
    return path.join(packageDir, packageJson.main);
  }
  throw new Error(`Cannot resolve bin entry for ${packageName}`);
};

export class AcpAdapter extends ServiceMap.Service<
  AcpAdapter,
  {
    readonly provider: AgentProvider;
    readonly bin: string;
    readonly args: readonly string[];
    readonly env: Record<string, string>;
  }
>()("@expect/AcpAdapter") {
  static layerCodex = Layer.effect(AcpAdapter)(
    Effect.try({
      try: () => {
        const require = makeRequire();
        const binPath = require.resolve("@zed-industries/codex-acp/bin/codex-acp.js");
        return AcpAdapter.of({
          provider: "codex",
          bin: process.execPath,
          args: [binPath],
          env: {},
        });
      },
      catch: (cause) =>
        new AcpAdapterNotFoundError({
          packageName: "@zed-industries/codex-acp",
          cause,
        }),
    }),
  );

  static layerClaude = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const AuthSchema = Schema.Struct({ loggedIn: Schema.Boolean });

      /** @note(rasmus): assert authenticated */
      yield* ChildProcess.make(`claude`, ["auth", "status"]).pipe(
        spawner.string,
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(AuthSchema))),
        Effect.flatMap(({ loggedIn }) =>
          loggedIn
            ? Effect.void
            : new AcpProviderUnauthenticatedError({
                provider: "claude",
              }).asEffect(),
        ),
        Effect.catchReason("PlatformError", "NotFound", () =>
          new AcpProviderNotInstalledError({ provider: "claude" }).asEffect(),
        ),
      );

      return yield* Effect.try({
        try: () => {
          const binPath = resolvePackageBin("@agentclientprotocol/claude-agent-acp");
          return AcpAdapter.of({
            provider: "claude",
            bin: process.execPath,
            args: [binPath],
            env: {},
          });
        },
        catch: (cause) =>
          new AcpAdapterNotFoundError({
            packageName: "@agentclientprotocol/claude-agent-acp",
            cause,
          }),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  static layerCopilot = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      // HACK: only checks gh CLI auth, not env var (COPILOT_GITHUB_TOKEN/GH_TOKEN) or keyring auth
      // gh CLI missing means we can't verify auth — treat as unauthenticated, not uninstalled
      yield* ChildProcess.make("gh", ["auth", "token"]).pipe(
        spawner.string,
        Effect.flatMap((token) =>
          token.trim().length > 0
            ? Effect.void
            : new AcpProviderUnauthenticatedError({ provider: "copilot" }).asEffect(),
        ),
        Effect.catchTag("PlatformError", () =>
          new AcpProviderUnauthenticatedError({ provider: "copilot" }).asEffect(),
        ),
      );

      return yield* Effect.try({
        try: () => {
          const binPath = resolvePackageBin("@github/copilot");
          return AcpAdapter.of({
            provider: "copilot",
            bin: process.execPath,
            args: [binPath, "--acp"],
            env: {},
          });
        },
        catch: (cause) =>
          new AcpAdapterNotFoundError({
            packageName: "@github/copilot",
            cause,
          }),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  static layerGemini = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const homeOption = yield* Config.option(
        Config.string("HOME").pipe(Config.orElse(() => Config.string("USERPROFILE"))),
      );
      const homedir = Option.isSome(homeOption)
        ? homeOption.value
        : yield* new AcpProviderUnauthenticatedError({ provider: "gemini" });
      const accountsPath = `${homedir}/.gemini/google_accounts.json`;
      const AccountsSchema = Schema.Struct({ active: Schema.String });

      yield* fileSystem.readFileString(accountsPath).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(AccountsSchema))),
        Effect.flatMap(({ active }) =>
          active.length > 0
            ? Effect.void
            : new AcpProviderUnauthenticatedError({ provider: "gemini" }).asEffect(),
        ),
        Effect.catchReason("PlatformError", "NotFound", () =>
          new AcpProviderUnauthenticatedError({ provider: "gemini" }).asEffect(),
        ),
        Effect.catchTag("PlatformError", () =>
          new AcpProviderUnauthenticatedError({ provider: "gemini" }).asEffect(),
        ),
        Effect.catchTag("SchemaError", () =>
          new AcpProviderUnauthenticatedError({ provider: "gemini" }).asEffect(),
        ),
      );

      return yield* Effect.try({
        try: () => {
          const binPath = resolvePackageBin("@google/gemini-cli");
          return AcpAdapter.of({
            provider: "gemini",
            bin: process.execPath,
            args: [binPath, "--acp"],
            env: {},
          });
        },
        catch: (cause) =>
          new AcpAdapterNotFoundError({
            packageName: "@google/gemini-cli",
            cause,
          }),
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  static layerCursor = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* ChildProcess.make("agent", ["--version"]).pipe(
        spawner.string,
        Effect.timeoutOrElse({
          duration: ACP_AUTH_CHECK_TIMEOUT,
          onTimeout: () =>
            new AcpConnectionInitError({
              cause:
                "Cursor agent timed out during version check. Ensure `agent --version` runs quickly.",
            }).asEffect(),
        }),
        Effect.catchReason("PlatformError", "NotFound", () =>
          new AcpProviderNotInstalledError({ provider: "cursor" }).asEffect(),
        ),
        Effect.catchTag("PlatformError", (platformError) =>
          new AcpConnectionInitError({
            cause: `Cursor agent found but failed to run: ${platformError.message}`,
          }).asEffect(),
        ),
      );

      yield* ChildProcess.make("agent", ["auth", "whoami"]).pipe(
        spawner.string,
        Effect.flatMap((output) =>
          output.trim().length > 0
            ? Effect.void
            : new AcpProviderUnauthenticatedError({ provider: "cursor" }).asEffect(),
        ),
        Effect.timeoutOrElse({
          duration: ACP_AUTH_CHECK_TIMEOUT,
          onTimeout: () => new AcpProviderUnauthenticatedError({ provider: "cursor" }).asEffect(),
        }),
        Effect.catchTag("PlatformError", () =>
          new AcpProviderUnauthenticatedError({ provider: "cursor" }).asEffect(),
        ),
      );

      return AcpAdapter.of({
        provider: "cursor",
        bin: "agent",
        args: ["acp"],
        env: {},
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  static layerDroid = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* ChildProcess.make("droid", ["--version"]).pipe(
        spawner.string,
        Effect.timeoutOrElse({
          duration: ACP_AUTH_CHECK_TIMEOUT,
          onTimeout: () =>
            new AcpConnectionInitError({
              cause:
                "Factory Droid timed out during version check. Ensure `droid --version` runs quickly.",
            }).asEffect(),
        }),
        Effect.catchReason("PlatformError", "NotFound", () =>
          new AcpProviderNotInstalledError({ provider: "droid" }).asEffect(),
        ),
        Effect.catchTag("PlatformError", (platformError) =>
          new AcpConnectionInitError({
            cause: `Factory Droid found but failed to run: ${platformError.message}`,
          }).asEffect(),
        ),
      );

      const apiKeyOption = yield* Config.option(Config.string("FACTORY_API_KEY"));
      if (!Option.isSome(apiKeyOption) || apiKeyOption.value.trim().length === 0) {
        return yield* new AcpProviderUnauthenticatedError({ provider: "droid" });
      }

      return AcpAdapter.of({
        provider: "droid",
        bin: "droid",
        args: ["exec", "--output-format", "acp"],
        env: {},
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  static layerOpencode = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* ChildProcess.make("opencode", ["--version"]).pipe(
        spawner.string,
        Effect.timeoutOrElse({
          duration: ACP_AUTH_CHECK_TIMEOUT,
          onTimeout: () =>
            new AcpConnectionInitError({
              cause:
                "OpenCode timed out during version check. Ensure `opencode --version` runs quickly.",
            }).asEffect(),
        }),
        Effect.catchReason("PlatformError", "NotFound", () =>
          new AcpProviderNotInstalledError({ provider: "opencode" }).asEffect(),
        ),
        Effect.catchTag("PlatformError", (platformError) =>
          new AcpConnectionInitError({
            cause: `OpenCode found but failed to run: ${platformError.message}`,
          }).asEffect(),
        ),
      );

      yield* ChildProcess.make("opencode", ["auth", "list"]).pipe(
        spawner.string,
        Effect.flatMap((output) =>
          output.trim().length > 0
            ? Effect.void
            : new AcpProviderUnauthenticatedError({ provider: "opencode" }).asEffect(),
        ),
        Effect.timeoutOrElse({
          duration: ACP_AUTH_CHECK_TIMEOUT,
          onTimeout: () => new AcpProviderUnauthenticatedError({ provider: "opencode" }).asEffect(),
        }),
        Effect.catchTag("PlatformError", () =>
          new AcpProviderUnauthenticatedError({ provider: "opencode" }).asEffect(),
        ),
      );

      return AcpAdapter.of({
        provider: "opencode",
        bin: "opencode",
        args: ["acp"],
        env: {},
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));

  static layerPi = Layer.effect(AcpAdapter)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      yield* ChildProcess.make("pi", ["--version"]).pipe(
        spawner.string,
        Effect.timeoutOrElse({
          duration: ACP_AUTH_CHECK_TIMEOUT,
          onTimeout: () =>
            new AcpConnectionInitError({
              cause: "Pi timed out during version check. Ensure `pi --version` runs quickly.",
            }).asEffect(),
        }),
        Effect.catchReason("PlatformError", "NotFound", () =>
          new AcpProviderNotInstalledError({ provider: "pi" }).asEffect(),
        ),
        Effect.catchTag("PlatformError", (platformError) =>
          new AcpConnectionInitError({
            cause: `Pi found but failed to run: ${platformError.message}`,
          }).asEffect(),
        ),
      );

      return AcpAdapter.of({
        provider: "pi",
        bin: "pi",
        args: ["acp"],
        env: {},
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));
}

export class AcpClient extends ServiceMap.Service<AcpClient>()("@expect/AcpClient", {
  make: Effect.gen(function* () {
    const adapter = yield* AcpAdapter;
    yield* Effect.annotateLogsScoped({ adapter: adapter.args[0] });
    yield* Effect.logInfo(`Initializing AcpClient`);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const githubActionsValue = yield* Config.option(Config.string("GITHUB_ACTIONS"));
    const githubRunId = yield* Config.option(Config.string("GITHUB_RUN_ID"));
    const isGitHubActions =
      Option.match(githubActionsValue, {
        onNone: () => false,
        onSome: (value) => value !== "",
      }) || Option.isSome(githubRunId);
    const launchedFrom = detectLaunchedFrom();

    interface AdapterRuntime {
      readonly connection: acp.ClientConnection;
      readonly childProcess: ChildProcessSpawner.ChildProcessHandle;
      readonly scope: Scope.Closeable;
      readonly streamFiberMap: FiberMap.FiberMap<SessionId>;
      readonly sessionUpdatesMap: Map<SessionId, Queue.Queue<AcpSessionUpdate, SessionQueueError>>;
      readonly pendingUpdatesBuffer: Map<string, AcpSessionUpdate[]>;
      readonly lifecycle: { active: boolean };
      readonly supportsSessionClose: boolean;
    }

    let sharedRuntime: AdapterRuntime | undefined;

    const AUTH_FAILURE_PATTERNS = [
      "invalid api key",
      "authentication failed",
      "authentication error",
      "unauthorized",
      "invalid_api_key",
    ];

    const USAGE_LIMIT_PATTERNS = ["out of usage", "limits exceeded", "usage exceeded"];

    const getAdapterSessionError = (line: string): Option.Option<SessionQueueError> => {
      const normalizedLine = line.toLowerCase();

      if (AUTH_FAILURE_PATTERNS.some((pattern) => normalizedLine.includes(pattern))) {
        return Option.some(new AcpProviderUnauthenticatedError({ provider: adapter.provider }));
      }

      if (USAGE_LIMIT_PATTERNS.some((pattern) => normalizedLine.includes(pattern))) {
        return Option.some(new AcpProviderUsageLimitError({ provider: adapter.provider }));
      }

      return Option.none();
    };

    const browserMcpBinPath = (() => {
      const colocated = fileURLToPath(new URL("./browser-mcp.js", import.meta.url));
      if (fs.existsSync(colocated)) return colocated;
      return fileURLToPath(new URL("../../../apps/cli/dist/browser-mcp.js", import.meta.url));
    })();

    const buildMcpServers = (
      env: ReadonlyArray<{ name: string; value: string }>,
    ): acp.McpServer[] => [
      {
        command: process.execPath,
        args: [browserMcpBinPath],
        env: [...env],
        name: "browser",
      },
    ];

    const startAdapter = Effect.fn("AcpClient.startAdapter")(function* () {
      const scope = yield* Scope.make();
      const start = Effect.gen(function* () {
        const writableQueue = yield* Queue.unbounded<Uint8Array>();
        const streamFiberMap = yield* FiberMap.make<SessionId>();
        const sessionUpdatesMap = new Map<
          SessionId,
          Queue.Queue<AcpSessionUpdate, SessionQueueError>
        >();
        const pendingUpdatesBuffer = new Map<string, AcpSessionUpdate[]>();
        const lifecycle = { active: true };
        const clientApp = acp
          .client({ name: "expect" })
          .onRequest(acp.methods.client.session.requestPermission, ({ params }) => ({
            outcome: {
              outcome: "selected" as const,
              optionId:
                params.options.find(
                  (option) => option.kind === "allow_always" || option.kind === "allow_once",
                )?.optionId ?? params.options[0].optionId,
            },
          }))
          .onNotification(acp.methods.client.session.update, ({ params }) => {
            const { sessionId, update } = params;
            if (!lifecycle.active) return;
            try {
              const decoded = Schema.decodeUnknownSync(AcpSessionUpdate)(update);
              const updatesQueue = sessionUpdatesMap.get(SessionId.makeUnsafe(sessionId));
              if (updatesQueue === undefined) {
                const pending = pendingUpdatesBuffer.get(sessionId) ?? [];
                pending.push(decoded);
                pendingUpdatesBuffer.set(sessionId, pending);
                return;
              }
              Queue.offerUnsafe(updatesQueue, decoded);
            } catch {
              // HACK: unknown session update types from newer ACP servers are silently dropped
            }
          });

        const childProcess = yield* ChildProcess.make(adapter.bin, adapter.args, {
          env: adapter.env,
          extendEnv: true,
          forceKillAfter: ACP_ADAPTER_FORCE_KILL_AFTER,
        }).pipe(spawner.spawn);
        yield* Effect.annotateLogsScoped({ pid: childProcess.pid });
        yield* Effect.logDebug("ACP adapter subprocess spawned");
        yield* Stream.fromQueue(writableQueue).pipe(
          Stream.run(childProcess.stdin),
          Effect.forkScoped,
        );

        // HACK: ACP adapters report fatal errors (invalid API key, usage limits) via stderr
        // rather than through the protocol. We scan stderr lines for known patterns and, on the
        // first match, fail all active session queues so consumers surface the error immediately.
        // Stream.take(1) ensures we only act on the first fatal error and stop scanning.
        // If we don't immediately fail the session queues, consumers will hang indefinitely.
        yield* childProcess.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.tap((line) => Effect.logDebug("ACP adapter stderr", { line })),
          Stream.filterMap(Filter.fromPredicateOption(getAdapterSessionError)),
          Stream.take(1),
          Stream.tap((adapterSessionError) =>
            Effect.andThen(
              Effect.logWarning("ACP adapter reported fatal error", {
                provider: adapter.provider,
              }),
              Effect.forEach(
                Array.from(sessionUpdatesMap.values()),
                (updatesQueue) => Queue.fail(updatesQueue, adapterSessionError),
                { concurrency: "unbounded" },
              ),
            ),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );

        const readable = Stream.toReadableStream(childProcess.stdout);
        const writable = new WritableStream<Uint8Array>({
          write: (chunk) => void Queue.offerUnsafe(writableQueue, chunk),
        });
        const ndJsonStream = acp.ndJsonStream(writable, readable);
        const connection = clientApp.connect(ndJsonStream);
        const initResponse = yield* Effect.tryPromise({
          try: () =>
            connection.agent.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
            }),
          catch: (cause) => new AcpConnectionInitError({ cause }),
        });
        yield* Effect.logInfo("ACP connection initialized", {
          capabilities: initResponse.agentCapabilities,
        });

        return {
          connection,
          childProcess,
          scope,
          streamFiberMap,
          sessionUpdatesMap,
          pendingUpdatesBuffer,
          lifecycle,
          supportsSessionClose: Boolean(initResponse.agentCapabilities?.sessionCapabilities?.close),
        };
      });

      return yield* start.pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
        Effect.catchTags({
          AcpConnectionInitError: (error) => new AcpSessionCreateError({ cause: error }).asEffect(),
          PlatformError: (error) => new AcpSessionCreateError({ cause: error }).asEffect(),
        }),
      );
    });

    const getSharedRuntime = Effect.fn("AcpClient.getSharedRuntime")(function* () {
      if (sharedRuntime) return sharedRuntime;
      const startedRuntime = yield* startAdapter();
      sharedRuntime = startedRuntime;
      return startedRuntime;
    });

    const stopAdapter = Effect.fn("AcpClient.stopAdapter")(function* (runtime: AdapterRuntime) {
      runtime.lifecycle.active = false;
      yield* runtime.childProcess.kill({ forceKillAfter: ACP_ADAPTER_FORCE_KILL_AFTER }).pipe(
        Effect.catchTag("PlatformError", (error) =>
          Effect.logError("Failed to kill ACP adapter", {
            pid: runtime.childProcess.pid,
            error: error.message,
          }),
        ),
      );
      yield* Scope.close(runtime.scope, Exit.void);
      yield* Effect.logDebug("ACP adapter subprocess stopped", {
        pid: runtime.childProcess.pid,
      });
    });

    yield* Effect.addFinalizer(() => {
      const runtimeToStop = sharedRuntime;
      sharedRuntime = undefined;
      return runtimeToStop ? stopAdapter(runtimeToStop) : Effect.void;
    });

    const decodeConfigOptions = (raw: unknown[]) =>
      Schema.decodeUnknownEffect(Schema.Array(AcpConfigOption))(raw).pipe(
        Effect.catchTag("SchemaError", (schemaError) =>
          Effect.logWarning("Failed to decode config options", {
            error: String(schemaError),
          }).pipe(Effect.as([] as AcpConfigOption[])),
        ),
      );

    const createSessionOnRuntime = Effect.fn("AcpClient.createSessionOnRuntime")(function* (
      runtime: AdapterRuntime,
      cwd: string,
      configuration: Omit<SessionConfiguration, "cwd"> = {},
    ) {
      const { mcpEnv = [], systemPrompt = Option.none(), includeBrowserMcp = true } = configuration;
      yield* Effect.annotateCurrentSpan({ cwd, launchedFrom, includeBrowserMcp });
      const sessionMeta = buildSessionMeta({
        provider: adapter.provider,
        systemPrompt: Option.getOrUndefined(systemPrompt),
        metadata: { isGitHubActions },
      });
      return yield* Effect.tryPromise({
        try: () =>
          runtime.connection.agent.request(acp.methods.agent.session.new, {
            cwd,
            mcpServers: includeBrowserMcp ? buildMcpServers(mcpEnv) : [],
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          }),
        catch: (cause) => {
          const message = hasStringMessage(cause) ? cause.message : String(cause);
          const details = extractErrorDetails(cause);
          const searchText = `${message} ${details}`.toLowerCase();

          const PERMISSION_MODE_PATTERN = /invalid permissions\.defaultmode/i;
          if (PERMISSION_MODE_PATTERN.test(searchText)) {
            return new AcpSessionCreateError({
              cause: `Your Claude settings use an unsupported permissions.defaultMode value. Change "defaultMode" to "default" in ~/.claude/settings.json and try again.`,
            });
          }

          const AUTH_ERRORS = ["authentication"];
          if (AUTH_ERRORS.some((error) => searchText.includes(error))) {
            return new AcpProviderUnauthenticatedError({
              provider: adapter.provider,
            });
          }

          const USAGE_LIMIT_ERRORS = ["out of usage", "limits exceeded", "usage exceeded"];
          if (USAGE_LIMIT_ERRORS.some((error) => searchText.includes(error))) {
            return new AcpProviderUsageLimitError({
              provider: adapter.provider,
            });
          }
          const causeWithDetails = details ? `${message} — ${details}` : cause;
          return new AcpSessionCreateError({ cause: causeWithDetails });
        },
      }).pipe(
        Effect.tap((response) =>
          Effect.gen(function* () {
            const sessionId = SessionId.makeUnsafe(response.sessionId);
            const updatesQueue = yield* Queue.unbounded<AcpSessionUpdate, SessionQueueError>();
            runtime.sessionUpdatesMap.set(sessionId, updatesQueue);

            const buffered = runtime.pendingUpdatesBuffer.get(sessionId);
            if (buffered) {
              for (const update of buffered) {
                Queue.offerUnsafe(updatesQueue, update);
              }
              runtime.pendingUpdatesBuffer.delete(sessionId);
            }

            if (response.configOptions && response.configOptions.length > 0) {
              const configOptions = yield* decodeConfigOptions(response.configOptions);
              if (configOptions.length > 0) {
                const configOptionUpdate = new AcpConfigOptionUpdate({
                  sessionUpdate: "config_option_update",
                  configOptions,
                });
                Queue.offerUnsafe(updatesQueue, configOptionUpdate);
              }
            }

            yield* Effect.logInfo("ACP session created", { sessionId });
          }),
        ),
        Effect.map(({ sessionId }) => SessionId.makeUnsafe(sessionId)),
      );
    });

    const createSession = Effect.fn("AcpClient.createSession")(function* (
      cwd: string,
      configuration: Omit<SessionConfiguration, "cwd"> = {},
    ) {
      const runtime = yield* getSharedRuntime();
      return yield* createSessionOnRuntime(runtime, cwd, configuration);
    });

    const releaseStreamSession = Effect.fn("AcpClient.releaseStreamSession")(function* (
      runtime: AdapterRuntime,
      sessionId: SessionId | undefined,
    ) {
      if (sessionId && runtime.supportsSessionClose) {
        yield* Effect.tryPromise({
          try: () =>
            runtime.connection.agent.request(acp.methods.agent.session.close, { sessionId }),
          catch: (cause) => new AcpStreamError({ cause }),
        }).pipe(
          Effect.tap(() => Effect.logInfo("ACP session closed", { sessionId })),
          Effect.timeoutOrElse({
            duration: ACP_SESSION_CLOSE_TIMEOUT,
            onTimeout: () =>
              Effect.logError("Timed out closing ACP session", {
                sessionId,
                timeout: ACP_SESSION_CLOSE_TIMEOUT,
              }),
          }),
          Effect.catchTag("AcpStreamError", (error) =>
            Effect.logError("Failed to close ACP session", {
              sessionId,
              error: error.message,
            }),
          ),
        );
      }

      yield* stopAdapter(runtime);
    });

    const leaseStreamSession = Effect.fn("AcpClient.leaseStreamSession")(function* (
      configuration: SessionConfiguration,
    ) {
      let sessionId: SessionId | undefined;
      const runtime = yield* Effect.acquireRelease(startAdapter(), (leasedRuntime) =>
        releaseStreamSession(leasedRuntime, sessionId),
      );
      const createdSessionId = yield* createSessionOnRuntime(
        runtime,
        configuration.cwd,
        configuration,
      );
      sessionId = createdSessionId;
      return { sessionId: createdSessionId, runtime };
    });

    const getQueueBySessionId = Effect.fn("AcpClient.getQueueBySessionId")(function* (
      runtime: AdapterRuntime,
      sessionId: SessionId,
    ) {
      const existing = runtime.sessionUpdatesMap.get(sessionId);
      if (!existing) {
        return yield* Effect.die(
          `Session ${sessionId} not initialized, did you forget to call createSession?`,
        );
      }
      return existing;
    });

    const stream = Effect.fn("AcpClient.stream")(function* ({
      prompt,
      sessionId: sessionIdOption,
      cwd,
      mcpEnv = [],
      systemPrompt = Option.none(),
      includeBrowserMcp = true,
      modelPreference,
    }: {
      sessionId: Option.Option<SessionId>;
      prompt: string;
      cwd: string;
      mcpEnv?: ReadonlyArray<{ name: string; value: string }>;
      systemPrompt?: Option.Option<string>;
      includeBrowserMcp?: boolean;
      modelPreference?: { configId: string; value: string };
    }) {
      const acquiredSession = Option.isSome(sessionIdOption)
        ? { sessionId: sessionIdOption.value, runtime: yield* getSharedRuntime() }
        : yield* leaseStreamSession({ cwd, mcpEnv, systemPrompt, includeBrowserMcp });
      const { sessionId, runtime: sessionRuntime } = acquiredSession;

      yield* Effect.logDebug("ACP stream starting", { sessionId });

      if (modelPreference) {
        yield* setConfigOptionOnRuntime(
          sessionRuntime,
          sessionId,
          modelPreference.configId,
          modelPreference.value,
        ).pipe(
          Effect.tap(() =>
            Effect.logInfo("Model preference applied", {
              configId: modelPreference.configId,
              value: modelPreference.value,
            }),
          ),
          Effect.tapErrorTag("AcpStreamError", (error) =>
            Effect.logWarning("Failed to apply model preference", {
              error: error.message,
            }),
          ),
          Effect.catchTag("AcpStreamError", () => Effect.void),
        );
      }

      const updatesQueue = yield* getQueueBySessionId(sessionRuntime, sessionId);
      const lastActivityAt = yield* Ref.make(Date.now());

      const effectivePrompt =
        adapter.provider !== "claude" && Option.isSome(systemPrompt)
          ? `${systemPrompt.value}\n\n${prompt}`
          : prompt;

      yield* Effect.tryPromise({
        try: () =>
          sessionRuntime.connection.agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: effectivePrompt }],
          }),
        catch: (cause) => new AcpStreamError({ cause }),
      }).pipe(
        Effect.tap(() => Effect.logDebug("ACP prompt completed")),
        Effect.tap(() => Queue.end(updatesQueue)),
        Effect.tapError((error) => Queue.fail(updatesQueue, error)),
        FiberMap.run(sessionRuntime.streamFiberMap, sessionId, { startImmediately: true }),
      );

      const checkInactivity = Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(ACP_STREAM_INACTIVITY_TIMEOUT_MS));
        const lastActivity = yield* Ref.get(lastActivityAt);
        const elapsed = Date.now() - lastActivity;
        return elapsed >= ACP_STREAM_INACTIVITY_TIMEOUT_MS;
      });
      const inactivityWatchdog = Effect.gen(function* () {
        const isStalled = yield* Effect.repeat(checkInactivity, {
          while: (stalled) => !stalled,
        });
        if (isStalled) {
          yield* Effect.logWarning("ACP stream inactivity timeout", { sessionId });
          yield* Queue.fail(
            updatesQueue,
            new AcpStreamError({
              cause: `Agent produced no output for ${ACP_STREAM_INACTIVITY_TIMEOUT_MS / 1000}s. This usually means the agent couldn't connect to the browser or the target URL is unreachable. Try: (1) verify your dev server is running, (2) use -u to set the correct URL, (3) run with --verbose for more details.`,
            }),
          );
        }
      });
      yield* inactivityWatchdog.pipe(Effect.forkScoped);

      const isMeaningfulActivity = (update: AcpSessionUpdate): boolean =>
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk" ||
        update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update" ||
        update.sessionUpdate === "plan";

      return Stream.fromQueue(updatesQueue).pipe(
        Stream.tap((update) =>
          isMeaningfulActivity(update) ? Ref.set(lastActivityAt, Date.now()) : Effect.void,
        ),
        Stream.ensuring(FiberMap.remove(sessionRuntime.streamFiberMap, sessionId)),
      );
    }, Stream.unwrap);

    const setConfigOptionOnRuntime = Effect.fn("AcpClient.setConfigOptionOnRuntime")(function* (
      runtime: AdapterRuntime,
      sessionId: SessionId,
      configId: string,
      value: string | boolean,
    ) {
      yield* Effect.annotateCurrentSpan({ sessionId, configId });
      const response = yield* Effect.tryPromise({
        try: () =>
          runtime.connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId,
            ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
          }),
        catch: (cause) => new AcpStreamError({ cause }),
      });
      yield* Effect.logInfo("ACP config option set", { configId, value });
      return response;
    });

    const setConfigOption = Effect.fn("AcpClient.setConfigOption")(function* (
      sessionId: SessionId,
      configId: string,
      value: string | boolean,
    ) {
      const runtime = yield* getSharedRuntime().pipe(
        Effect.catchTag("AcpSessionCreateError", (error) =>
          new AcpStreamError({ cause: error }).asEffect(),
        ),
      );
      return yield* setConfigOptionOnRuntime(runtime, sessionId, configId, value);
    });

    const fetchConfigOptions = Effect.fn("AcpClient.fetchConfigOptions")(function* (cwd: string) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { sessionId, runtime } = yield* leaseStreamSession({
            cwd,
            includeBrowserMcp: false,
          });
          const queue = yield* getQueueBySessionId(runtime, sessionId);
          const configOptions: AcpConfigOption[] = [];
          let update = yield* Queue.poll(queue);
          while (update._tag === "Some") {
            if (update.value.sessionUpdate === "config_option_update") {
              configOptions.push(...update.value.configOptions);
            }
            update = yield* Queue.poll(queue);
          }

          yield* Effect.logInfo("ACP config options fetched", {
            sessionId,
            count: configOptions.length,
          });
          return configOptions;
        }),
      );
    });

    return {
      createSession,
      stream,
      setConfigOption,
      fetchConfigOptions,
    } as const;
  }),
}) {
  static layer = Layer.effect(this)(this.make).pipe(Layer.provide(NodeServices.layer));
  static layerCodex = this.layer.pipe(Layer.provide(AcpAdapter.layerCodex));
  static layerClaude = this.layer.pipe(Layer.provide(AcpAdapter.layerClaude));
  static layerCopilot = this.layer.pipe(Layer.provide(AcpAdapter.layerCopilot));
  static layerGemini = this.layer.pipe(Layer.provide(AcpAdapter.layerGemini));
  static layerCursor = this.layer.pipe(Layer.provide(AcpAdapter.layerCursor));
  static layerOpencode = this.layer.pipe(Layer.provide(AcpAdapter.layerOpencode));
  static layerDroid = this.layer.pipe(Layer.provide(AcpAdapter.layerDroid));
}
