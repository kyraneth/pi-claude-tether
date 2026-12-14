import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModels: () => [],
}));
vi.mock("../src/process-manager", async (original) => ({
  ...(await original<typeof import("../src/process-manager")>()),
  validateCliAuth: vi.fn(), // Test the command's probes, not startup probes.
}));

import register from "../index";
import { ACCOUNT_ENTRY_TYPE } from "../src/account-command";
import { accountConfigDir, readAccounts, writeAccounts } from "../src/accounts";

const opaqueResponse = "terminal-only-fixture#state";
let scratch: string;
let trace: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude login's test-"));
  trace = join(scratch, "invocations");
  vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "default,work");
  vi.stubEnv("PATH", scratch); // Only the isolated fixture can resolve.
  vi.stubEnv("XDG_DATA_HOME", join(scratch, "data"));
  vi.stubEnv("LOGIN_TEST_TRACE", trace);
  writeFileSync(trace, "");
  writeFileSync(
    join(scratch, "claude"),
    `#!/bin/sh
[ "$1" = auth ] || exit 1
printf '%s %s\\n' "$2" "$CLAUDE_CONFIG_DIR" >> "$LOGIN_TEST_TRACE"
case "$2" in
login)
  printf 'Open https://example.invalid/?state=terminal-only-fixture\\nPaste code here: '
  IFS= read -r code
  [ "$code" = '${opaqueResponse}' ] || exit 3
  printf '%s\\n' "$@" > "$CLAUDE_CONFIG_DIR/verified"
  ;;
status)
  [ -f "$CLAUDE_CONFIG_DIR/verified" ] || { printf '{"loggedIn":false}'; exit 1; }
  case "$CLAUDE_CONFIG_DIR" in */accounts/*/claude-config) name=\${CLAUDE_CONFIG_DIR%/claude-config}; name=\${name##*/} ;; *) name=default ;; esac
  printf '{"loggedIn":true,"email":"%s@example.com","subscriptionType":"pro"}' "$name"
  ;;
logout) ;;
*) exit 4 ;;
esac
`,
    { mode: 0o700 },
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function setup() {
  const pi = {
    on: vi.fn(),
    registerProvider: vi.fn(),
    registerCommand: vi.fn(),
  };
  register(pi as any);
  const command = (name: string) =>
    pi.registerCommand.mock.calls.find(([key]) => key === name)?.[1];
  const ctx = {
    hasUI: true,
    sessionManager: {
      getBranch: () => [
        {
          type: "custom",
          customType: ACCOUNT_ENTRY_TYPE,
          data: { account: "work" },
        },
      ],
    },
    ui: {
      notify: vi.fn(),
      input: vi.fn(async () => opaqueResponse),
      confirm: vi.fn(async (_title: string, _message: string) => false),
    },
  };
  return { command, ctx };
}

describe.skipIf(process.platform === "win32")(
  "native Claude sign-in handoff",
  () => {
    it.each([
      ["claude-login", "", "work", ["--claudeai"]],
      ["claude-login", "default", "default", ["--claudeai"]],
      ["claude-accounts", "login work", "work", ["--claudeai"]],
      [
        "claude-accounts",
        "add extra --console --email o'connor@example.com --sso",
        "extra",
        ["--console", "--email", "o'connor@example.com", "--sso"],
      ],
    ] as const)(
      "%s %s hands %s to a separate terminal",
      async (name, args, account, flags) => {
        const { command, ctx } = setup();
        const dir = accountConfigDir(account);
        if (name === "claude-login")
          expect(command(name)?.getArgumentCompletions("wo")).toEqual([
            { value: "work", label: "work" },
          ]);
        ctx.ui.confirm.mockImplementation(async (_title, message) => {
          expect(readFileSync(trace, "utf8")).toBe("");
          const commandLine = message
            .split("\n")
            .find((line) => line.startsWith("CLAUDE_CONFIG_DIR="));
          expect(commandLine).toBeDefined();
          // This models the user in a separate shell. Its response is never returned to Pi.
          const nativeOutput = execFileSync("/bin/sh", ["-c", commandLine!], {
            input: opaqueResponse + "\n",
            encoding: "utf8",
          });
          expect(nativeOutput).toContain("state=terminal-only-fixture");
          return true;
        });
        writeAccounts({ accounts: [{ name: "work", pending: true }] });
        await command(name)?.handler(args, ctx);
        expect(
          ctx.ui.input,
          "Pi must never request the OAuth response",
        ).not.toHaveBeenCalled();
        expect(ctx.ui.confirm).toHaveBeenCalledOnce();
        expect(
          JSON.stringify([
            ...ctx.ui.confirm.mock.calls,
            ...ctx.ui.notify.mock.calls,
          ]),
        ).not.toContain("terminal-only-fixture");
        expect(
          readFileSync(join(dir, "verified"), "utf8").trimEnd().split("\n"),
        ).toEqual(["auth", "login", ...flags]);
        expect(readFileSync(trace, "utf8").trimEnd().split("\n")).toEqual([
          `login ${dir}`,
          `status ${dir}`,
        ]);
        expect(ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining(`${account}@example.com (pro)`),
          "info",
        );
        expect(readAccounts().accounts).toContainEqual(
          expect.objectContaining({
            name: account,
            email: `${account}@example.com`,
            plan: "pro",
          }),
        );
      },
    );

    it("cancels the login-all walk without probing after cancellation or claiming authentication", async () => {
      const { command, ctx } = setup();
      vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "work,next");
      const accounts = [{ name: "work", pending: true }];
      writeAccounts({ accounts });
      await command("claude-accounts")?.handler("login --all", ctx);
      expect(ctx.ui.input).not.toHaveBeenCalled();
      expect(ctx.ui.confirm).toHaveBeenCalledOnce();
      expect(readFileSync(trace, "utf8")).toBe(
        `status ${accountConfigDir("work")}\n`,
      );
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringMatching(/cancelled/i),
        "error",
      );
      expect(readAccounts().accounts).toEqual(accounts);
    });

    it("still revokes a profile through the official logout command without input", async () => {
      vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "");
      writeAccounts({
        accounts: [{ name: "default" }, { name: "work" }],
        default: "default",
      });
      const { command, ctx } = setup();
      await command("claude-accounts")?.handler("remove work --revoke", ctx);
      expect(readFileSync(trace, "utf8")).toBe(
        `logout ${accountConfigDir("work")}\n`,
      );
      expect(ctx.ui.input).not.toHaveBeenCalled();
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
      expect(readAccounts().accounts).toEqual([{ name: "default" }]);
    });

    it("keeps an added profile pending when status cannot verify sign-in", async () => {
      const { command, ctx } = setup();
      ctx.ui.confirm.mockResolvedValue(true);
      await command("claude-accounts")?.handler("add next", ctx);
      expect(ctx.ui.input).not.toHaveBeenCalled();
      expect(ctx.ui.confirm).toHaveBeenCalledOnce();
      expect(readFileSync(trace, "utf8")).toBe(
        `status ${accountConfigDir("next")}\n`,
      );
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("did not report this profile signed in"),
        "error",
      );
      expect(readAccounts().accounts).toContainEqual(
        expect.objectContaining({ name: "next", pending: true }),
      );
    });
  },
);
