import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@earendil-works/pi-ai/providers/all", () => ({ getBuiltinModels: () => [] }));
vi.mock("../src/process-manager", async (original) => ({
  ...await original<typeof import("../src/process-manager")>(),
  validateCliAuth: vi.fn(), // Test the command's probes, not startup probes.
}));

import register from "../index";
import { ACCOUNT_ENTRY_TYPE } from "../src/account-command";
import { accountConfigDir, readAccounts, writeAccounts } from "../src/accounts";

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-login-test-"));
  vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "default,work");
  vi.stubEnv("PATH", scratch); // Only the isolated fixture can resolve.
  writeFileSync(join(scratch, "claude"), `#!/bin/sh
[ "$1" = auth ] || exit 1
case "$2" in
login)
  [ "$3" = --claudeai ] || exit 2
  printf '%s' "$$" > "$CLAUDE_CONFIG_DIR/login-pid"
  printf 'Open https://claude.ai/sign-in-fixture\nPaste code here: '
  IFS= read -r code
  [ "$code" = 'fixture#state' ] || exit 3
  printf verified > "$CLAUDE_CONFIG_DIR/verified"
  ;;
status)
  [ -f "$CLAUDE_CONFIG_DIR/verified" ] || { printf '{"loggedIn":false}'; exit 1; }
  case "$CLAUDE_CONFIG_DIR" in */accounts/work/claude-config) email=work@example.com ;; *) email=default@example.com ;; esac
  printf '{"loggedIn":true,"email":"%s","subscriptionType":"pro"}' "$email"
  ;;
*) exit 4 ;;
esac
`, { mode: 0o700 });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function setup() {
  const pi = { on: vi.fn(), registerProvider: vi.fn(), registerCommand: vi.fn() };
  register(pi as any);
  const command = (name: string) => pi.registerCommand.mock.calls.find(([key]) => key === name)?.[1];
  const ctx = {
    hasUI: true,
    mode: "tui",
    sessionManager: { getBranch: () => [{ type: "custom", customType: ACCOUNT_ENTRY_TYPE, data: { account: "work" } }] },
    ui: { notify: vi.fn(), input: vi.fn(async () => "fixture#state"), onTerminalInput: vi.fn(() => vi.fn()) },
  };
  return { command, ctx };
}

describe.skipIf(process.platform === "win32")("/claude-login", () => {
  it.each([
    ["claude-login", "", "work"],
    ["claude-login", "default", "default"],
    ["claude-accounts", "login work", "work"],
  ])("%s %s uses official login and shows verified identity for %s", async (name, args, account) => {
    const { command, ctx } = setup();
    if (name === "claude-login") expect(command(name)?.getArgumentCompletions("wo")).toEqual([{ value: "work", label: "work" }]);
    await command(name)?.handler(args, ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("https://claude.ai/sign-in-fixture"), "info");
    expect(ctx.ui.input).toHaveBeenCalledWith(expect.stringContaining("Paste code"), undefined, expect.anything());
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(`${account}@example.com (pro)`), "info");
    expect(readAccounts().accounts).toContainEqual(expect.objectContaining({ name: account, email: `${account}@example.com`, plan: "pro" }));
  });

  it("cancels and reaps the login child without claiming authentication", async ({ onTestFinished }) => {
    const { command, ctx } = setup();
    const login = command("claude-login");
    expect(login).toBeDefined();
    // The fixture ignores TERM: cancellation must not depend on the CLI's cooperation.
    const binary = join(scratch, "claude");
    writeFileSync(binary, readFileSync(binary, "utf8").replace("login)\n", "login)\n  trap '' TERM\n"));
    writeAccounts({ accounts: [{ name: "work", pending: true }] });
    ctx.ui.input.mockImplementation(() => new Promise(() => {}));
    let cancel: any;
    const unsubscribe = vi.fn();
    ctx.ui.onTerminalInput.mockImplementation((handler?: any) => {
      cancel = handler;
      return unsubscribe;
    });
    ctx.ui.notify.mockImplementation((message) => {
      if (String(message).includes("https://claude.ai/sign-in-fixture")) cancel("\x1b");
    });
    const pidPath = join(accountConfigDir("work"), "login-pid");
    onTestFinished(() => {
      if (!existsSync(pidPath)) return;
      try { process.kill(Number(readFileSync(pidPath, "utf8")), "SIGKILL"); } catch { /* already closed */ }
    });
    await login.handler("", ctx);
    const pid = Number(readFileSync(pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/cancelled/i), expect.any(String));
    expect(readAccounts().accounts).toEqual([{ name: "work", pending: true }]);
  });
});
