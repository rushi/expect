import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Cause, Effect, Exit, Layer, Option, Stream } from "effect";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { AcpAdapter, AcpClient, SessionId } from "../src/acp-client";
import { AgentStreamOptions } from "../src/types";

const fakeAcp = vi.hoisted(() => {
  const newSessionRequests: acp.NewSessionRequest[] = [];
  const promptRequests: acp.PromptRequest[] = [];
  const closeRequests: acp.CloseSessionRequest[] = [];
  const agentContexts: acp.AgentContext[] = [];
  const spawnedProcessIds: number[] = [];
  const killedProcessIds: number[] = [];
  const configOptionIds: string[] = [];
  return {
    closeSupported: true,
    hangPrompt: false,
    failPrompt: false,
    failClose: false,
    hangClose: false,
    failKill: false,
    connectionCount: 0,
    newSessionRequests,
    promptRequests,
    closeRequests,
    agentContexts,
    spawnedProcessIds,
    killedProcessIds,
    configOptionIds,
  };
});

vi.mock("@agentclientprotocol/sdk/unstable", async (importOriginal) => {
  const original = await importOriginal<typeof acp>();
  const { methods } = original;

  const createFakeAgent = (connectionId: number) => {
    let sessionCount = 0;
    return original
      .agent({ name: "fake-agent" })
      .onRequest(methods.agent.initialize, ({ client }) => {
        fakeAcp.agentContexts.push(client);
        return {
          protocolVersion: original.PROTOCOL_VERSION,
          agentCapabilities: {
            sessionCapabilities: fakeAcp.closeSupported ? { close: {} } : {},
          },
        };
      })
      .onRequest(methods.agent.session.new, ({ params }) => {
        fakeAcp.newSessionRequests.push(params);
        sessionCount++;
        const configOptionId = fakeAcp.configOptionIds[connectionId - 1];
        return {
          sessionId: `session-${sessionCount}`,
          ...(configOptionId
            ? {
                configOptions: [
                  {
                    id: configOptionId,
                    name: configOptionId,
                    type: "boolean" as const,
                    currentValue: true,
                  },
                ],
              }
            : {}),
        };
      })
      .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
        fakeAcp.promptRequests.push(params);
        if (fakeAcp.failPrompt) {
          throw original.RequestError.internalError(undefined, "Prompt failed");
        }
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done" },
          },
        });
        if (fakeAcp.hangPrompt) {
          return new Promise<acp.PromptResponse>(() => {});
        }
        return { stopReason: "end_turn" as const };
      })
      .onRequest(methods.agent.session.close, ({ params }) => {
        fakeAcp.closeRequests.push(params);
        if (fakeAcp.hangClose) {
          return new Promise<acp.CloseSessionResponse>(() => {});
        }
        if (fakeAcp.failClose) {
          return Promise.reject(original.RequestError.internalError(undefined, "Close failed"));
        }
        return {};
      })
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: [] }));
  };

  class FakeClientApp extends original.ClientApp {
    override connect() {
      fakeAcp.connectionCount++;
      return super.connect(createFakeAgent(fakeAcp.connectionCount));
    }
  }

  return {
    ...original,
    client: (options?: acp.AppOptions) => new FakeClientApp(options),
    ndJsonStream: () => ({}),
  };
});

vi.mock("@effect/platform-node/NodeServices", async () => {
  // HACK: mock factories run before static imports are initialized.
  const { Effect, Layer, Sink, Stream } = await import("effect");
  const { ChildProcessSpawner } = await import("effect/unstable/process");
  const PlatformError = await import("effect/PlatformError");
  const childProcessSpawner = ChildProcessSpawner.make(() => {
    const processId = fakeAcp.spawnedProcessIds.length + 1;
    fakeAcp.spawnedProcessIds.push(processId);
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(processId),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      isRunning: Effect.succeed(true),
      kill: () => {
        fakeAcp.killedProcessIds.push(processId);
        if (fakeAcp.failKill) {
          return Effect.fail(
            PlatformError.badArgument({
              module: "ChildProcess",
              method: "kill",
              description: "Kill failed",
            }),
          );
        }
        return Effect.void;
      },
      stdin: Sink.drain,
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
    return Effect.succeed(handle);
  });

  return {
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
  };
});

const adapterLayer = Layer.succeed(AcpAdapter, {
  provider: "codex",
  bin: "fake-acp-adapter",
  args: [],
  env: {},
});

const runWithClient = <A, E>(effect: Effect.Effect<A, E, AcpClient>) =>
  effect.pipe(
    Effect.provide(AcpClient.layer),
    Effect.provide(adapterLayer),
    Effect.scoped,
    Effect.runPromise,
  );

const drainStream = (options: {
  readonly sessionId?: Option.Option<SessionId>;
  readonly includeBrowserMcp?: boolean;
  readonly mcpEnv?: ReadonlyArray<{ name: string; value: string }>;
  readonly systemPrompt?: Option.Option<string>;
  readonly cwd?: string;
}) =>
  Effect.gen(function* () {
    const client = yield* AcpClient;
    return yield* client
      .stream({
        cwd: options.cwd ?? "/repo",
        sessionId: options.sessionId ?? Option.none(),
        prompt: "Run the test",
        systemPrompt: options.systemPrompt ?? Option.none(),
        mcpEnv: options.mcpEnv ?? [],
        ...(options.includeBrowserMcp === undefined
          ? {}
          : { includeBrowserMcp: options.includeBrowserMcp }),
      })
      .pipe(Stream.runDrain);
  });

describe("AcpClient session lifecycle", () => {
  beforeEach(() => {
    fakeAcp.closeSupported = true;
    fakeAcp.hangPrompt = false;
    fakeAcp.failPrompt = false;
    fakeAcp.failClose = false;
    fakeAcp.hangClose = false;
    fakeAcp.failKill = false;
    fakeAcp.newSessionRequests.length = 0;
    fakeAcp.promptRequests.length = 0;
    fakeAcp.closeRequests.length = 0;
    fakeAcp.agentContexts.length = 0;
    fakeAcp.connectionCount = 0;
    fakeAcp.spawnedProcessIds.length = 0;
    fakeAcp.killedProcessIds.length = 0;
    fakeAcp.configOptionIds.length = 0;
  });

  it("defaults stream options to browser MCP", () => {
    const options = new AgentStreamOptions({
      cwd: "/repo",
      sessionId: Option.none(),
      prompt: "Run the test",
      systemPrompt: Option.none(),
    });

    expect(options.includeBrowserMcp).toBe(true);
  });

  it("includes browser MCP by default and disables it with an empty server list", async () => {
    await runWithClient(
      Effect.gen(function* () {
        yield* drainStream({});
        yield* drainStream({ includeBrowserMcp: false });
      }),
    );

    expect(fakeAcp.newSessionRequests).toHaveLength(2);
    expect(fakeAcp.newSessionRequests[0].mcpServers).toHaveLength(1);
    expect(fakeAcp.newSessionRequests[0].mcpServers?.[0]?.name).toBe("browser");
    expect(fakeAcp.newSessionRequests[1].mcpServers).toEqual([]);
    expect(fakeAcp.spawnedProcessIds).toEqual([1, 2]);
  });

  it("closes a created session after normal completion", async () => {
    await runWithClient(drainStream({}));

    expect(fakeAcp.closeRequests).toEqual([{ sessionId: "session-1" }]);
  });

  it("preserves a prompt error when session close also fails", async () => {
    fakeAcp.failPrompt = true;
    fakeAcp.failClose = true;

    const exit = await runWithClient(Effect.exit(drainStream({})));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.pretty(exit.cause)).toContain("Prompt failed");
    }
    expect(fakeAcp.closeRequests).toEqual([{ sessionId: "session-1" }]);
  });

  it("closes a created session after downstream early termination", async () => {
    fakeAcp.hangPrompt = true;

    await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        yield* client
          .stream({
            cwd: "/repo",
            sessionId: Option.none(),
            prompt: "Run the test",
            systemPrompt: Option.none(),
          })
          .pipe(Stream.take(1), Stream.runDrain);
      }),
    );

    expect(fakeAcp.closeRequests).toEqual([{ sessionId: "session-1" }]);
  });

  it("does not fail a completed stream when session close rejects", async () => {
    fakeAcp.failClose = true;

    const exit = await runWithClient(Effect.exit(drainStream({})));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(fakeAcp.closeRequests).toEqual([{ sessionId: "session-1" }]);
  });

  it("does not close a caller-supplied session", async () => {
    await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        const sessionId = yield* client.createSession("/repo");
        yield* drainStream({ sessionId: Option.some(sessionId) });
      }),
    );

    expect(fakeAcp.closeRequests).toEqual([]);
  });

  it("keeps a public session alive across internal config and stream releases", async () => {
    fakeAcp.closeSupported = false;

    const lifecycle = await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        const sessionId = yield* client.createSession("/repo");
        yield* client.fetchConfigOptions("/repo");
        yield* drainStream({ includeBrowserMcp: false });
        const killedBeforeExplicit = [...fakeAcp.killedProcessIds];
        yield* drainStream({ sessionId: Option.some(sessionId) });
        return {
          killedBeforeExplicit,
          killedAfterExplicit: [...fakeAcp.killedProcessIds],
        };
      }),
    );

    expect(lifecycle.killedBeforeExplicit).toEqual([2, 3]);
    expect(lifecycle.killedAfterExplicit).toEqual([2, 3]);
    expect(fakeAcp.spawnedProcessIds).toEqual([1, 2, 3]);
    expect(fakeAcp.promptRequests).toHaveLength(2);
  });

  it("runs concurrent close-less leases on independent adapters", async () => {
    fakeAcp.closeSupported = false;
    fakeAcp.hangPrompt = true;

    await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        const stream = client.stream({
          cwd: "/repo",
          sessionId: Option.none(),
          prompt: "Run the test",
          systemPrompt: Option.none(),
        });
        yield* Effect.all(
          [stream, stream].map((current) => current.pipe(Stream.take(1), Stream.runDrain)),
          { concurrency: "unbounded" },
        );
      }),
    );

    expect(fakeAcp.newSessionRequests).toHaveLength(2);
    expect(fakeAcp.promptRequests).toHaveLength(2);
    expect(fakeAcp.spawnedProcessIds).toEqual([1, 2]);
    expect([...fakeAcp.killedProcessIds].sort()).toEqual([1, 2]);
  });

  it("uses dedicated adapters for close-less runs", async () => {
    fakeAcp.closeSupported = false;

    await runWithClient(
      Effect.gen(function* () {
        yield* drainStream({ includeBrowserMcp: false });
        yield* drainStream({ includeBrowserMcp: false });
      }),
    );

    expect(fakeAcp.newSessionRequests).toHaveLength(2);
    expect(fakeAcp.promptRequests).toHaveLength(2);
    expect(fakeAcp.closeRequests).toEqual([]);
    expect(fakeAcp.spawnedProcessIds).toEqual([1, 2]);
    expect(fakeAcp.killedProcessIds).toEqual([1, 2]);
  });

  it("does not fail a completed stream when adapter kill fails", async () => {
    fakeAcp.closeSupported = false;
    fakeAcp.failKill = true;

    const exit = await runWithClient(Effect.exit(drainStream({})));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(fakeAcp.killedProcessIds).toEqual([1]);
  });

  it("fetches config without browser MCP and closes the config session", async () => {
    const configOptions = await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        return yield* client.fetchConfigOptions("/repo");
      }),
    );

    expect(configOptions).toEqual([]);
    expect(fakeAcp.newSessionRequests[0].mcpServers).toEqual([]);
    expect(fakeAcp.closeRequests).toEqual([{ sessionId: "session-1" }]);
  });

  it("uses dedicated adapters for close-less config fetches", async () => {
    fakeAcp.closeSupported = false;

    await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        yield* client.fetchConfigOptions("/repo");
        yield* client.fetchConfigOptions("/repo");
      }),
    );

    expect(fakeAcp.newSessionRequests).toHaveLength(2);
    expect(fakeAcp.closeRequests).toEqual([]);
    expect(fakeAcp.spawnedProcessIds).toEqual([1, 2]);
    expect(fakeAcp.killedProcessIds).toEqual([1, 2]);
  });

  it("does not leak stale updates or config between dedicated runtimes", async () => {
    fakeAcp.closeSupported = false;
    fakeAcp.configOptionIds.push("model-1");

    const [firstOptions, secondOptions] = await runWithClient(
      Effect.gen(function* () {
        const client = yield* AcpClient;
        const first = yield* client.fetchConfigOptions("/repo");
        yield* Effect.promise(() =>
          fakeAcp.agentContexts[0].notify(acp.methods.client.session.update, {
            sessionId: "session-1",
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [
                {
                  id: "stale-model",
                  name: "stale-model",
                  type: "boolean",
                  currentValue: true,
                },
              ],
            },
          }),
        );
        const second = yield* client.fetchConfigOptions("/repo");
        return [first, second] as const;
      }),
    );

    expect(firstOptions.map((option) => option.id)).toEqual(["model-1"]);
    expect(secondOptions).toEqual([]);
    expect(fakeAcp.spawnedProcessIds).toEqual([1, 2]);
  });

  it("times out session close and still kills the dedicated runtime", async () => {
    vi.useFakeTimers();
    fakeAcp.hangClose = true;

    try {
      const resultPromise = runWithClient(Effect.exit(drainStream({})));
      await vi.advanceTimersByTimeAsync(2000);
      const exit = await resultPromise;

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(fakeAcp.closeRequests).toEqual([{ sessionId: "session-1" }]);
      expect(fakeAcp.killedProcessIds).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });
});
