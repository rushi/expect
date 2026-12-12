import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { CLI_SESSION_FILE, DAEMON_HOST, TMP_ARTIFACT_OUTPUT_DIRECTORY } from "@expect/browser/mcp";
import {
  DAEMON_HEALTH_TIMEOUT_MS,
  DAEMON_PLAYWRIGHT_TIMEOUT_MS,
  DAEMON_TOOL_TIMEOUT_MS,
} from "../constants";

const DAEMON_POLL_INTERVAL_MS = 100;
const DAEMON_STARTUP_TIMEOUT_MS = 15_000;
const DAEMON_STARTUP_LOCK_FILE = `${CLI_SESSION_FILE}.startup.lock`;
const DAEMON_STARTUP_LOCK_FILE_MODE = 0o600;
const DAEMON_LOCK_STALE_MARGIN_MS = DAEMON_STARTUP_TIMEOUT_MS;
const DAEMON_LOCK_STALE_MS =
  DAEMON_HEALTH_TIMEOUT_MS + DAEMON_STARTUP_TIMEOUT_MS + DAEMON_LOCK_STALE_MARGIN_MS;

interface SessionInfo {
  readonly pid: number;
  readonly port: number;
}

interface DaemonStartupLock {
  readonly pid: number;
  readonly token: string;
}

interface ToolResultContent {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

export interface ToolResult {
  readonly content: readonly ToolResultContent[];
}

const isSessionInfo = (value: unknown): value is SessionInfo =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  "port" in value &&
  typeof value.pid === "number" &&
  typeof value.port === "number";

const isDaemonStartupLock = (value: unknown): value is DaemonStartupLock =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  "token" in value &&
  typeof value.pid === "number" &&
  typeof value.token === "string";

const hasErrorCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

const readSession = (): SessionInfo | undefined => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(CLI_SESSION_FILE, "utf-8"));
    return isSessionInfo(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const getLiveSession = (): SessionInfo | undefined => {
  const session = readSession();
  return session && isProcessAlive(session.pid) ? session : undefined;
};

export const isDaemonRunning = (): boolean => Boolean(getLiveSession());

const fetchJsonWithTimeout = async (url: string, timeoutMs: number): Promise<unknown> => {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "GET", signal: abortController.signal });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
};

type DaemonHealth = "healthy" | "invalid" | "unresponsive" | "busy";

const getDaemonHealth = async (session: SessionInfo): Promise<DaemonHealth> => {
  try {
    const body = await fetchJsonWithTimeout(
      `http://${DAEMON_HOST}:${session.port}/health`,
      DAEMON_HEALTH_TIMEOUT_MS,
    );
    const healthy =
      typeof body === "object" &&
      body !== null &&
      "ok" in body &&
      "pid" in body &&
      body.ok === true &&
      body.pid === session.pid;
    return healthy ? "healthy" : "invalid";
  } catch (error) {
    return error instanceof Error && error.name === "AbortError" ? "busy" : "unresponsive";
  }
};

const getHealthySession = async (): Promise<SessionInfo | undefined> => {
  const session = getLiveSession();
  if (!session) {
    return undefined;
  }
  return (await getDaemonHealth(session)) === "healthy" ? session : undefined;
};

const terminateDaemonProcess = (pid: number): boolean => {
  try {
    const command = childProcess.execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    });
    const isDaemon = command.includes("browser-daemon") || command.includes("start-http");
    if (!isDaemon) {
      return false;
    }
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
};

const readStartupLockSnapshot = (): string | undefined => {
  try {
    return fs.readFileSync(DAEMON_STARTUP_LOCK_FILE, "utf-8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
};

const takeOverStartupLock = (snapshot: string, ownerToken: string): void => {
  const takeoverFile = `${DAEMON_STARTUP_LOCK_FILE}.${ownerToken}.${crypto.randomUUID()}.takeover`;
  try {
    fs.renameSync(DAEMON_STARTUP_LOCK_FILE, takeoverFile);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }

  const movedSnapshot = fs.readFileSync(takeoverFile, "utf-8");
  if (movedSnapshot !== snapshot) {
    try {
      fs.linkSync(takeoverFile, DAEMON_STARTUP_LOCK_FILE);
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) {
        return;
      }
      throw error;
    }
    fs.unlinkSync(takeoverFile);
    return;
  }
  fs.unlinkSync(takeoverFile);
};

const isStartupLockStale = (snapshot: string): boolean => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot);
  } catch {}
  if (isDaemonStartupLock(parsed) && !isProcessAlive(parsed.pid)) {
    return true;
  }
  try {
    const stats = fs.statSync(DAEMON_STARTUP_LOCK_FILE);
    return Date.now() - stats.mtimeMs >= DAEMON_LOCK_STALE_MS;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
};

const acquireStartupLock = async (): Promise<DaemonStartupLock> => {
  const deadline = Date.now() + DAEMON_STARTUP_TIMEOUT_MS + DAEMON_POLL_INTERVAL_MS;
  const owner = { pid: process.pid, token: crypto.randomUUID() };

  while (true) {
    try {
      fs.writeFileSync(DAEMON_STARTUP_LOCK_FILE, JSON.stringify(owner), {
        encoding: "utf-8",
        flag: "wx",
        mode: DAEMON_STARTUP_LOCK_FILE_MODE,
      });
      return owner;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }

    const snapshot = readStartupLockSnapshot();
    if (snapshot === undefined) continue;
    if (isStartupLockStale(snapshot)) {
      takeOverStartupLock(snapshot, owner.token);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for daemon startup lock");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, DAEMON_POLL_INTERVAL_MS);
    });
  }
};

const releaseStartupLock = (owner: DaemonStartupLock): void => {
  const snapshot = readStartupLockSnapshot();
  if (snapshot === JSON.stringify(owner)) {
    takeOverStartupLock(snapshot, owner.token);
  }
};

const waitForChildSession = (child: childProcess.ChildProcess): Promise<SessionInfo> =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + DAEMON_STARTUP_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
    };
    const onError = (error: Error) => {
      settled = true;
      cleanup();
      reject(error);
    };
    const onExit = () => {
      settled = true;
      cleanup();
      reject(new Error("Daemon exited before writing its session"));
    };
    const poll = async () => {
      const session = await getHealthySession();
      if (settled) {
        return;
      }
      if (session) {
        settled = true;
        cleanup();
        resolve(session);
        return;
      }
      if (Date.now() >= deadline) {
        settled = true;
        cleanup();
        reject(new Error("Daemon failed to start within timeout"));
        return;
      }
      timer = setTimeout(poll, DAEMON_POLL_INTERVAL_MS);
    };

    child.once("error", onError);
    child.once("exit", onExit);
    void poll();
  });

const terminateAndReap = async (child: childProcess.ChildProcess): Promise<void> => {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
};

const removeSessionFileOwnedBy = (pid: number | undefined): void => {
  if (pid === undefined) {
    return;
  }
  const session = readSession();
  if (session?.pid !== pid) {
    return;
  }
  try {
    fs.unlinkSync(CLI_SESSION_FILE);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }
};

const spawnDaemon = async (): Promise<SessionInfo> => {
  const daemonBin = path.join(path.dirname(new URL(import.meta.url).pathname), "browser-daemon.js");
  const child = childProcess.spawn(process.execPath, [daemonBin], {
    stdio: "ignore",
    detached: true,
  });

  let session: SessionInfo | undefined;
  try {
    session = await waitForChildSession(child);
    if (session.pid === child.pid) {
      child.unref();
    }
    return session;
  } finally {
    if (session?.pid !== child.pid) {
      try {
        await terminateAndReap(child);
      } finally {
        removeSessionFileOwnedBy(child.pid);
      }
    }
  }
};

const startDaemon = async (): Promise<SessionInfo> => {
  const existing = getLiveSession();
  const existingHealth = existing ? await getDaemonHealth(existing) : undefined;
  if (existing && existingHealth === "healthy") {
    return existing;
  }
  if (existing && existingHealth === "busy") {
    throw new Error(
      `Daemon pid ${existing.pid} is busy or unresponsive; retry after the active tool finishes, or kill ${existing.pid}.`,
    );
  }

  const startupLock = await acquireStartupLock();
  try {
    const selected = getLiveSession();
    const health = selected ? await getDaemonHealth(selected) : undefined;
    if (selected && health === "healthy") {
      return selected;
    }
    if (selected && health === "busy") {
      throw new Error(
        `Daemon pid ${selected.pid} is busy or unresponsive; retry after the active tool finishes, or kill ${selected.pid}.`,
      );
    }
    if (selected) {
      const terminated = health === "unresponsive" && terminateDaemonProcess(selected.pid);
      const cleanup = terminated
        ? "sent SIGTERM"
        : `it may still be running (kill ${selected.pid})`;
      console.error(`Replacing unresponsive daemon pid ${selected.pid}; ${cleanup}.`);
      removeSessionFileOwnedBy(selected.pid);
    }
    return await spawnDaemon();
  } finally {
    releaseStartupLock(startupLock);
  }
};

let activeDaemonStartup: Promise<SessionInfo> | undefined;

export const ensureDaemon = (): Promise<SessionInfo> => {
  if (activeDaemonStartup) {
    return activeDaemonStartup;
  }
  activeDaemonStartup = startDaemon().finally(() => {
    activeDaemonStartup = undefined;
  });
  return activeDaemonStartup;
};

export const stripUndefined = (args: Record<string, unknown>): Record<string, unknown> => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return cleaned;
};

const DAEMON_RECOVERY_HINT = 'Run "expect close", or stop the daemon process, then retry.';

export const callTool = async (
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> => {
  const session = await ensureDaemon();
  const toolTimeoutMs =
    toolName === "playwright" ? DAEMON_PLAYWRIGHT_TIMEOUT_MS : DAEMON_TOOL_TIMEOUT_MS;
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), toolTimeoutMs);
  let response: Response;
  let responseBody: string;
  try {
    response = await fetch(`http://${DAEMON_HOST}:${session.port}/${toolName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(stripUndefined(args)),
      signal: abortController.signal,
    });
    responseBody = await response.text();
  } catch (error) {
    const reason = abortController.signal.aborted
      ? `timed out after ${toolTimeoutMs / 1000}s`
      : `could not reach the browser daemon (${error instanceof Error ? error.message : String(error)})`;
    throw new Error(
      `Tool ${toolName} ${reason}. Daemon pid ${session.pid}. ${DAEMON_RECOVERY_HINT}`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`Tool ${toolName} failed (${response.status}): ${responseBody}`);
  }
  return JSON.parse(responseBody);
};

export const killDaemon = (): boolean => {
  const session = readSession();
  if (!session) {
    return false;
  }
  try {
    process.kill(session.pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
};

export const printToolResult = (result: ToolResult) => {
  for (const block of result.content) {
    if (block.type === "text" && block.text) {
      process.stdout.write(block.text + "\n");
    }
    if (block.type === "image" && block.data) {
      const outputPath = path.join(TMP_ARTIFACT_OUTPUT_DIRECTORY, `screenshot-${Date.now()}.png`);
      fs.mkdirSync(TMP_ARTIFACT_OUTPUT_DIRECTORY, { recursive: true });
      fs.writeFileSync(outputPath, Buffer.from(block.data, "base64"));
      process.stdout.write(`Screenshot saved: ${outputPath}\n`);
    }
  }
};
