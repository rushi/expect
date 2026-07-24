export interface ProcessCleanupOptions {
  readonly onShutdown: () => Promise<void>;
}

export interface ProcessCleanupHandle {
  readonly shutdown: () => void;
}

export const registerProcessCleanup = (
  options: ProcessCleanupOptions,
): ProcessCleanupHandle => {
  let cleanedUp = false;

  const shutdownAndExit = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    void options.onShutdown().finally(() => process.exit(0));
  };

  process.once("SIGINT", shutdownAndExit);
  process.once("SIGTERM", shutdownAndExit);
  process.once("beforeExit", () => {
    if (cleanedUp) return;
    cleanedUp = true;
    void options.onShutdown();
  });

  return { shutdown: shutdownAndExit };
};
