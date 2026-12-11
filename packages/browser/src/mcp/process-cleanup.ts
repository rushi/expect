import { PROCESS_CLEANUP_TIMEOUT_MS } from "./constants";

export interface ProcessCleanupInput {
  readonly once: (event: "end" | "close", listener: () => void) => unknown;
}

export interface ProcessCleanupOptions {
  readonly onShutdown: () => Promise<void>;
  readonly input?: ProcessCleanupInput;
}

export interface ProcessCleanupHandle {
  readonly shutdown: (exitCode?: number) => void;
}

export const registerProcessCleanup = (options: ProcessCleanupOptions): ProcessCleanupHandle => {
  let cleanupPromise: Promise<void> | undefined;
  let exitScheduled = false;

  const runCleanup = () => {
    if (cleanupPromise) {
      return cleanupPromise;
    }

    const { promise, resolve } = Promise.withResolvers<void>();
    cleanupPromise = promise;
    const timeout = setTimeout(resolve, PROCESS_CLEANUP_TIMEOUT_MS);
    Promise.resolve()
      .then(options.onShutdown)
      .catch((cause: unknown) => {
        const message = `Browser cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}\n`;
        process.stderr.write(message);
      })
      .finally(() => {
        clearTimeout(timeout);
        resolve();
      });
    return cleanupPromise;
  };

  const shutdownAndExit = (exitCode = 0) => {
    if (exitScheduled) {
      return;
    }
    exitScheduled = true;
    void runCleanup().finally(() => process.exit(exitCode));
  };

  options.input?.once("end", () => shutdownAndExit());
  options.input?.once("close", () => shutdownAndExit());
  process.once("SIGINT", () => shutdownAndExit(0));
  process.once("SIGTERM", () => shutdownAndExit(0));
  process.once("beforeExit", () => {
    void runCleanup();
  });

  return { shutdown: shutdownAndExit };
};
