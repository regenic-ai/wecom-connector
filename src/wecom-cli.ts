import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const localRequire = createRequire(__filename);

const CLI_TIMEOUT_MS = 5_000;
const CACHE_MS = 15_000;

export interface WeComCliSession {
  chat_id: string;
  chat_name?: string;
  chat_type?: "single" | "group";
}

let testSessions: WeComCliSession[] | undefined;
let cache: { at: number; sessions: WeComCliSession[] } | undefined;
let loginForTests: ((input: { botId: string; secret: string }) => void) | undefined;

export function setWeComCliSessionsForTests(sessions?: WeComCliSession[]): void {
  testSessions = sessions;
  cache = undefined;
}

export function setWeComCliLoginForTests(
  login?: (input: { botId: string; secret: string }) => void,
): void {
  loginForTests = login;
}

/**
 * `wecom-cli auth init --manual` reads the Bot ID and Secret from a terminal.
 * The connector already stored both. A failed login leaves the saved config in place.
 */
export function loginWeComCli(input: { botId: string; secret: string }): void {
  const botId = input.botId.trim();
  const secret = input.secret.trim();
  if (!botId || !secret) {
    return;
  }
  if (loginForTests) {
    loginForTests({ botId, secret });
    return;
  }
  try {
    if (cliAuthorizedFor(botId)) {
      return;
    }
    runManualLogin(botId, secret);
  } catch {
    // The conversation list still falls back to the chat id.
  }
}

/**
 * Recent chats the authorized robot can name.
 * `wecom-cli message aibot sessions list` returns `chat_name`.
 * The long-connection callback does not. A missing CLI leaves the list empty.
 */
export async function listWeComCliSessions(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WeComCliSession[]> {
  if (testSessions) {
    return testSessions.map((session) => ({ ...session }));
  }
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) {
    return cache.sessions.map((session) => ({ ...session }));
  }
  const sessions = parseSessions(await runCli(cliInvocation(env)));
  cache = { at: now, sessions };
  return sessions.map((session) => ({ ...session }));
}

function cliInvocation(
  env: NodeJS.ProcessEnv,
  args: string[] = ["message", "aibot", "sessions", "list"],
): { command: string; args: string[] } {
  const override = env.WECOM_CLI?.trim() || env.REGENIC_WECOM_CLI?.trim();
  if (override) {
    return { command: override, args };
  }
  const bundled = bundledCli();
  if (bundled) {
    return { command: process.execPath, args: [bundled, ...args] };
  }
  return { command: "wecom-cli", args };
}

/** The copy installed with this connector, not a global `wecom-cli`. */
function bundledCli(): string | undefined {
  try {
    const pkgPath = localRequire.resolve("@wecom/cli/package.json");
    const bin = join(dirname(pkgPath), "bin", "wecom.js");
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

function cliAuthorizedFor(botId: string): boolean {
  const text = runPlain(["auth", "show"]);
  if (!/Status:\s*authorized\b/.test(text)) {
    return false;
  }
  const saved = /Bot ID:\s*(\S+)/.exec(text)?.[1];
  return !saved || saved === botId;
}

function runManualLogin(botId: string, secret: string): void {
  const command = cliInvocation(process.env, ["auth", "init", "--manual"]);
  const wrapped = scriptCommand(command);
  if (!wrapped) {
    return;
  }
  spawnSync(wrapped.command, wrapped.args, {
    input: `${botId}\n${secret}\n`,
    timeout: 20_000,
    env: process.env,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
}

function runPlain(args: string[]): string {
  const command = cliInvocation(process.env, args);
  const result = spawnSync(command.command, command.args, {
    timeout: 8_000,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  return result.stdout ?? "";
}

function scriptCommand(
  command: { command: string; args: string[] },
): { command: string; args: string[] } | undefined {
  if (process.platform === "darwin") {
    return { command: "script", args: ["-q", "/dev/null", command.command, ...command.args] };
  }
  if (process.platform === "linux") {
    const line = [command.command, ...command.args].map(shellQuote).join(" ");
    return { command: "script", args: ["-q", "-c", line, "/dev/null"] };
  }
  return undefined;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function runCli(invocation: { command: string; args: string[] }): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill();
    }, CLI_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(stdout);
    });
  });
}

function parseSessions(stdout: string): WeComCliSession[] {
  const text = stdout.trim();
  if (!text) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isObject(parsed) || !Array.isArray(parsed.sessions)) {
    return [];
  }
  return parsed.sessions.flatMap((item) => {
    if (!isObject(item)) {
      return [];
    }
    const chatId = stringValue(item.chat_id);
    if (!chatId) {
      return [];
    }
    const chatName = stringValue(item.chat_name);
    const chatType = item.chat_type === "single" || item.chat_type === "group"
      ? item.chat_type
      : undefined;
    return [{
      chat_id: chatId,
      ...(chatName ? { chat_name: chatName } : {}),
      ...(chatType ? { chat_type: chatType } : {}),
    }];
  });
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
