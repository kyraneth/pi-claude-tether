import { resolve } from "node:path";
import { cliEnvironment, resolveCliPath } from "./process-manager.js";

export interface AccountUI {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  confirm(title: string, message: string): Promise<boolean>;
}

/** Pi shows a command; the separate, user-owned terminal handles all sign-in I/O. */
export async function confirmNativeLogin(
  dir: string,
  ui: AccountUI,
  options: { email?: string; sso?: boolean; console?: boolean },
  signal?: AbortSignal,
): Promise<void> {
  const binary = resolveCliPath(cliEnvironment(dir));
  if (!binary) throw new Error("Claude Code CLI not found on PATH");
  const args = ["auth", "login", options.console ? "--console" : "--claudeai"];
  if (options.email) args.push("--email", options.email);
  if (options.sso) args.push("--sso");

  const windows = process.platform === "win32";
  const quote = (value: string) =>
    windows
      ? `'${value.replace(/['‘’]/g, (char) => char + char)}'`
      : `'${value.replaceAll("'", "'\\''")}'`;
  const invocation = [quote(binary), ...args.map(quote)].join(" ");
  const command = windows
    ? `$env:CLAUDE_CONFIG_DIR = ${quote(resolve(dir))}; & ${invocation}`
    : `CLAUDE_CONFIG_DIR=${quote(resolve(dir))} ${invocation}`;
  if (
    signal?.aborted ||
    !(await ui.confirm(
      "Check Claude sign-in after the CLI finishes?",
      `On this host, run this command in a separate ${windows ? "PowerShell" : "POSIX shell"} terminal:\n\n${command}\n\nFollow Claude Code's instructions there. Never paste the sign-in code into Pi. Select Yes only after the CLI reports success; otherwise cancel here and stop the CLI in its terminal.`,
    )) ||
    signal?.aborted
  )
    throw new Error("Account authentication cancelled");
}
