import { render } from "ink";
import { QueryClientProvider } from "@tanstack/react-query";
import { RegistryProvider } from "@effect/atom-react";
import { Option } from "effect";
import { App } from "./components/app";
import { ALT_SCREEN_OFF, ALT_SCREEN_ON, SIGINT_EXIT_CODE, SIGTERM_EXIT_CODE } from "./constants";
import type { AgentBackend } from "@expect/agent";
import { queryClient } from "./query-client";
import { setInkInstance } from "./utils/clear-ink-display";
import { agentProviderAtom, verboseAtom } from "./data/runtime";
import { flushSession, trackSessionStarted } from "./utils/session-analytics";
import { usePreferencesStore } from "./stores/use-preferences";

const MOUSE_DISABLE = "\u001b[?1000l\u001b[?1006l";

export const renderApp = async (agent: AgentBackend) => {
  usePreferencesStore.getState().setAgentBackend(agent);
  const sessionStartedAt = Date.now();
  await trackSessionStarted(agent);

  process.stdout.write(ALT_SCREEN_ON);
  process.on("exit", () => process.stdout.write(MOUSE_DISABLE + ALT_SCREEN_OFF));
  const instance = render(
    <RegistryProvider
      initialValues={[
        [agentProviderAtom, Option.some(agent)],
        [verboseAtom, usePreferencesStore.getState().verbose],
      ]}
    >
      <QueryClientProvider client={queryClient}>
        <App agent={agent} />
      </QueryClientProvider>
    </RegistryProvider>,
  );
  setInkInstance(instance);

  let exitCode: number | undefined;
  const shutdown = (code: number) => {
    if (exitCode !== undefined) {
      return;
    }
    exitCode = code;
    instance.unmount();
  };
  const handleSigint = () => shutdown(SIGINT_EXIT_CODE);
  const handleSigterm = () => shutdown(SIGTERM_EXIT_CODE);
  process.once("SIGINT", handleSigint);
  process.once("SIGTERM", handleSigterm);

  try {
    await instance.waitUntilExit();
  } finally {
    process.removeListener("SIGINT", handleSigint);
    process.removeListener("SIGTERM", handleSigterm);
  }
  await flushSession(sessionStartedAt);
  process.stdout.write(MOUSE_DISABLE + ALT_SCREEN_OFF);
  process.exitCode = exitCode ?? 0;
};
