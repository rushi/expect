import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Effect, Layer, Option, Stream } from "effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Executor, Reporter } from "@expect/supervisor";
import { Analytics } from "@expect/shared/observability";
import { ChangesFor } from "@expect/shared/models";
import { runHeadless } from "../src/utils/run-test";

const createTestLayer = (onFinalize: () => void) => {
  const executorLayer = Layer.succeed(Executor, { execute: () => Stream.never });
  const finalizerLayer = Layer.effectDiscard(
    Effect.acquireRelease(Effect.void, () => Effect.sync(onFinalize)),
  );

  return Layer.mergeAll(executorLayer, Reporter.layer, Analytics.layerDev, finalizerLayer).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
};

let testLayer = createTestLayer(() => {});

vi.mock("../src/layers", () => ({ layerCli: () => testLayer }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("runHeadless", () => {
  it("runs scoped finalizers before exiting on timeout", async () => {
    const events: string[] = [];
    testLayer = createTestLayer(() => events.push("finalized"));
    vi.stubEnv("NO_TELEMETRY", "1");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      events.push(`exit:${code}`);
      return undefined as never;
    });

    await runHeadless({
      changesFor: ChangesFor.makeUnsafe({ _tag: "WorkingTree" }),
      instruction: "Test timeout cleanup",
      agent: "claude",
      verbose: false,
      headed: false,
      ci: true,
      noCookies: true,
      timeoutMs: Option.some(5),
      output: "json",
    });

    expect(events).toEqual(["finalized", "exit:1"]);
  });
});
