import { describe, expect, it } from "vite-plus/test";
import { Effect, Stream } from "effect";
import { Agent, type AgentStreamOptions } from "@expect/agent";
import { AcpAgentMessageChunk } from "@expect/shared/models";
import { Executor } from "../src/executor";
import { Git, GitRepoRoot } from "../src/git/git";
import { parseAssessmentResponse, Watch } from "../src/watch";

describe("Watch", () => {
  describe("parseAssessmentResponse", () => {
    it("parses exact 'run'", () => {
      expect(parseAssessmentResponse("run")).toBe("run");
    });

    it("parses exact 'skip'", () => {
      expect(parseAssessmentResponse("skip")).toBe("skip");
    });

    it("parses 'run' with whitespace", () => {
      expect(parseAssessmentResponse("  run  ")).toBe("run");
    });

    it("parses 'skip' with whitespace", () => {
      expect(parseAssessmentResponse("\n skip \n")).toBe("skip");
    });

    it("parses 'Run' case-insensitive", () => {
      expect(parseAssessmentResponse("Run")).toBe("run");
    });

    it("parses 'SKIP' case-insensitive", () => {
      expect(parseAssessmentResponse("SKIP")).toBe("skip");
    });

    it("parses response starting with 'run'", () => {
      expect(parseAssessmentResponse("run - changes affect UI")).toBe("run");
    });

    it("parses response starting with 'skip'", () => {
      expect(parseAssessmentResponse("skip - only comments")).toBe("skip");
    });

    it("returns undefined for unparseable response", () => {
      expect(parseAssessmentResponse("I think we should run tests")).toBeUndefined();
    });

    it("returns undefined for empty response", () => {
      expect(parseAssessmentResponse("")).toBeUndefined();
    });
  });

  it("assesses changes without browser MCP", async () => {
    let receivedOptions: AgentStreamOptions | undefined;
    const agent = Agent.of({
      stream: (options) => {
        receivedOptions = options;
        return Stream.make(
          new AcpAgentMessageChunk({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "skip" },
          }),
        );
      },
      createSession: () => Effect.die("Not used by watch assessment"),
      setConfigOption: () => Effect.die("Not used by watch assessment"),
      fetchConfigOptions: () => Effect.succeed([]),
    });

    const decision = await Effect.gen(function* () {
      const watch = yield* Watch;
      return yield* watch.assess([], "diff", "instruction");
    }).pipe(
      Effect.provide(Watch.layer),
      Effect.provideService(Agent, agent),
      Effect.provideService(GitRepoRoot, "/repo"),
      Effect.provideService(Git, {} as Git["Service"]),
      Effect.provideService(Executor, {} as Executor["Service"]),
      Effect.runPromise,
    );

    expect(decision).toBe("skip");
    expect(receivedOptions?.includeBrowserMcp).toBe(false);
    expect(receivedOptions?.mcpEnv).toEqual([]);
  });
});
