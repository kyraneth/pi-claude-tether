import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/process-manager", () => ({
  validateCliPresence: vi.fn(),
  validateCliAuth: vi.fn(),
  killAllProcesses: vi.fn(),
  cliAuthStatus: vi.fn(async () => ({ loggedIn: true, email: "a@example.test" })),
  runUsageReport: vi.fn(async () => ({ stdout: "", exitCode: 0 })),
}));
vi.mock("../src/provider", () => ({ streamViaCli: vi.fn() }));
vi.mock("../src/cli-process", () => ({ retireAllCliProcesses: vi.fn() }));
vi.mock("../src/handoff-broker", () => ({
  startHandoffBroker: vi.fn(async () => "socket"),
  stopHandoffBroker: vi.fn(),
}));
vi.mock("../src/mcp-config", () => ({
  writeSchemaFile: vi.fn(() => ({
    schemaPath: "schema",
    digest: "catalog-a",
    toolNames: ["read"],
    changed: false,
  })),
  cleanupMcpConfigFiles: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/compat", () => ({
  registerApiProvider: vi.fn(),
}));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinModels: () => [
    {
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      reasoning: true,
      input: ["text"],
      cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      contextWindow: 200000,
      maxTokens: 8192,
    },
  ],
}));
import register from "../index";
import { streamViaCli } from "../src/provider";
import { retireAllCliProcesses } from "../src/cli-process";
import { writeSchemaFile } from "../src/mcp-config";
import { RequestLedger } from "../src/request-ledger";

beforeEach(() => {
  vi.clearAllMocks();
});

function eventBus() {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel: string, data: unknown) {
      for (const handler of handlers.get(channel) ?? []) handler(data);
    },
    on(channel: string, handler: (data: unknown) => void) {
      if (!handlers.has(channel)) handlers.set(channel, new Set());
      handlers.get(channel)!.add(handler);
      return () => handlers.get(channel)!.delete(handler);
    },
  };
}

describe("allowance surfaces", () => {
  it("offers a Claude reader and registers /tether-usage and provider_allowance last", async () => {
    const pi = {
      on: vi.fn(),
      events: eventBus(),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
      appendEntry: vi.fn(),
    };
    register(pi as any);
    const commands = pi.registerCommand.mock.calls.map((call) => call[0]);
    expect(commands.at(-1)).toBe("tether-usage");
    expect(pi.registerTool.mock.calls.map((call) => call[0].name)).toEqual(["provider_allowance"]);
    const { queryAllowance } = await import("pi-tether-core/allowance");
    const { results, missing, conflicts } = await queryAllowance(pi as any, {
      targets: [{ provider: "pi-claude-tether" }],
    });
    expect(missing).toEqual([]);
    expect(conflicts).toEqual([]);
    expect(results).toHaveLength(1);
  });

  it("passes the serving account and every rate-limit event to the reader", () => {
    const pi = {
      on: vi.fn(),
      events: eventBus(),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
      appendEntry: vi.fn(),
    };
    register(pi as any);
    const stream = pi.registerProvider.mock.calls[0][1].streamSimple;
    stream({}, { systemPrompt: "pi", messages: [], tools: [] }, {});
    const options = vi.mocked(streamViaCli).mock.calls.at(-1)![2]!;
    expect(typeof options.onServingAccount).toBe("function");
    expect(() => options.onRateLimit?.({ status: "allowed", rateLimitType: "five_hour" })).not.toThrow();
  });
});

describe("pi ownership at registration", () => {
  it("never activates tools and advertises exactly the request's current tools, including none", async () => {
    const handlers = new Map<string, any>();
    const pi = {
      on: (event: string, fn: any) => handlers.set(event, fn),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      setActiveTools: vi.fn(),
      getAllTools: vi.fn(),
    };
    register(pi as any);
    const setStatus = vi.fn();
    await handlers.get("session_start")({}, { ui: { setStatus } });
    expect(pi.setActiveTools).not.toHaveBeenCalled();
    const stream = pi.registerProvider.mock.calls[0][1].streamSimple;
    const tool = {
      name: "read",
      description: "pi read",
      parameters: { type: "object" },
    };
    stream({}, { systemPrompt: "pi", messages: [], tools: [tool] }, {});
    const firstPrepare =
      vi.mocked(streamViaCli).mock.calls[0][2]?.prepareMcpConfig;
    await firstPrepare?.({ systemPrompt: "pi", messages: [], tools: [tool] });
    expect(writeSchemaFile).toHaveBeenLastCalledWith([
      { name: "read", description: "pi read", inputSchema: tool.parameters },
    ]);
    stream({}, { systemPrompt: "pi", messages: [], tools: [] }, {});
    const secondPrepare =
      vi.mocked(streamViaCli).mock.calls[1][2]?.prepareMcpConfig;
    expect(
      await secondPrepare?.({ systemPrompt: "pi", messages: [], tools: [] }),
    ).toBeUndefined();
    expect(writeSchemaFile).toHaveBeenCalledTimes(1);
    expect(pi.getAllTools).not.toHaveBeenCalled();
    expect(streamViaCli).toHaveBeenCalledTimes(2);
    for (const event of [
      "model_select",
      "session_tree",
      "session_compact",
      "session_shutdown",
    ]) {
      await handlers.get(event)({ type: event });
      expect(retireAllCliProcesses).toHaveBeenLastCalledWith(event);
    }
    expect(retireAllCliProcesses).toHaveBeenCalledTimes(5);
    expect(setStatus).toHaveBeenCalledWith("claude-rate-limit", undefined);
    expect(
      setStatus.mock.calls.some(([key]) => key === "claude-subagents"),
    ).toBe(false);
  });

  it("records new catalog staging once, without notifying Pi or writing to stderr", async () => {
    const ledger = vi.spyOn(RequestLedger, "toolCatalogStaged").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const handlers = new Map<string, any>();
      const pi = {
        on: (event: string, fn: any) => handlers.set(event, fn),
        registerProvider: vi.fn(),
        registerCommand: vi.fn(),
      };
      register(pi as any);
      const notify = vi.fn();
      await handlers.get("session_start")({}, { hasUI: true, ui: { notify } });
      const request = { messages: [], tools: [{ name: "read", description: "Read", parameters: { type: "object" } }] };
      pi.registerProvider.mock.calls[0][1].streamSimple({}, request, {});
      const prepare = vi.mocked(streamViaCli).mock.calls[0][2]!.prepareMcpConfig!;
      vi.mocked(writeSchemaFile).mockReturnValueOnce({
        schemaPath: "schema", digest: "catalog-a", toolNames: ["read"], changed: true,
      });
      await prepare(request);
      await prepare(request);
      expect(ledger).toHaveBeenCalledExactlyOnceWith(1);
      expect(notify).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      ledger.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("publishes concise rate limits, deduplicates display text, and clears on recovery", async () => {
    const handlers = new Map<string, any>();
    const pi = {
      on: (event: string, fn: any) => handlers.set(event, fn),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
    };
    register(pi as any);
    const setStatus = vi.fn();
    await handlers.get("session_start")({}, { ui: { setStatus } });
    pi.registerProvider.mock.calls[0][1].streamSimple(
      {},
      { systemPrompt: "pi", messages: [], tools: [] },
      {},
    );
    const push = vi.mocked(streamViaCli).mock.calls[0][2]!.onRateLimit!;
    const rate = {
      status: "allowed",
      rateLimitType: "five_hour",
      resetsAt: 1795306200,
      overageStatus: "rejected",
    };
    push(rate, "default");
    expect(setStatus).not.toHaveBeenCalled();
    const rejected = { ...rate, status: "rejected" };
    push(rejected, "b");
    push({ ...rejected, utilization: 1.1 }, "b");
    expect(setStatus.mock.calls).toEqual([
      ["claude-rate-limit", "Claude b · 5h limited · resets 11-22 00:10 UTC"],
    ]);
    push(rate, "b");
    expect(setStatus).toHaveBeenLastCalledWith("claude-rate-limit", undefined);
  });

  it("declares the prompt-cache lifetime and the warm decline for its provider", async () => {
    const localHandlers = new Map<string, any>();
    const pi = {
      on: (event: string, fn: any) => localHandlers.set(event, fn),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      setActiveTools: vi.fn(),
      getAllTools: vi.fn(),
    };
    register(pi as any);
    const models = pi.registerProvider.mock.calls[0][1].models;
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      // /session economics visibility: the lifetime Pi 1.4.0 documents for
      // anthropic models. No refresh is enabled through the CLI (below).
      expect(model.promptCache).toEqual({ short: 300, long: 3600 });
    }
    // The warm decline answers only for this provider's models.
    const decide = localHandlers.get("cache_warming_decision");
    expect(typeof decide).toBe("function");
    expect(
      await decide({}, { model: { provider: "pi-claude-tether" } }),
    ).toEqual({
      action: "stop",
    });
    expect(
      await decide({}, { model: { provider: "anthropic" } }),
    ).toBeUndefined();
    expect(await decide({}, {})).toBeUndefined();
    // The /claude-cli command reports installed/tested/latest.
    expect(pi.registerCommand).toHaveBeenCalledWith(
      "claude-cli",
      expect.objectContaining({ description: expect.any(String) }),
    );
    const command = pi.registerCommand.mock.calls.find(
      ([name]: any[]) => name === "claude-cli",
    )?.[1];
    expect(typeof command?.handler).toBe("function");
  });

  it("probes the single non-default account's directory at startup", async () => {
    // index.ts mirrors the provider's isSingleDefaultAccountSet rule: a
    // single NAMED entry must probe under accounts/<name>/claude-config so
    // the login hint names the directory that needs `claude auth login`.
    // Only the single-default account leaves directory resolution to the private Pi profile.
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "solo");
    const { validateCliAuth } = await import("../src/process-manager");
    const { accountConfigDir } = await import("../src/accounts");
    const freshPi = () => ({
      on: vi.fn(),
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      setActiveTools: vi.fn(),
      getAllTools: vi.fn(),
    });
    register(freshPi() as any);
    expect(validateCliAuth).toHaveBeenCalled();
    for (const call of vi.mocked(validateCliAuth).mock.calls) {
      expect(call[1]).toBe(accountConfigDir("solo"));
    }
    // Control: exactly ["default"] uses the default private Pi profile.
    vi.clearAllMocks();
    vi.stubEnv("PI_CLAUDE_TETHER_ACCOUNTS", "default");
    register(freshPi() as any);
    expect(validateCliAuth).toHaveBeenCalled();
    for (const call of vi.mocked(validateCliAuth).mock.calls) {
      expect(call[1]).toBeUndefined();
    }
    vi.unstubAllEnvs();
  });
});
