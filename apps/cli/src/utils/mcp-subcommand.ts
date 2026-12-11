import * as childProcess from "node:child_process";
import { once } from "node:events";
import * as os from "node:os";

const SIGNAL_EXIT_CODE_OFFSET = 128;
const UNKNOWN_EXIT_CODE = 1;

export const runMcpSubcommand = async (): Promise<number> => {
  const mcpBin = new URL("./browser-mcp.js", import.meta.url).pathname;
  const child = childProcess.spawn(process.execPath, [mcpBin], {
    stdio: "inherit",
    detached: process.platform !== "win32",
  });
  const onSigint = () => {
    child.kill("SIGINT");
  };
  const onSigterm = () => {
    child.kill("SIGTERM");
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
    const exitCode = signal
      ? SIGNAL_EXIT_CODE_OFFSET + os.constants.signals[signal]
      : UNKNOWN_EXIT_CODE;
    return code ?? exitCode;
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
};
