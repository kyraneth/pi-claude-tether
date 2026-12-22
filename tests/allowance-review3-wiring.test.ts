// Allowance review round 3 wiring, kept as a regression: the real factory, never an actual CLI.
import { it, vi, expect } from "vitest";
import { EventEmitter } from "node:events";
import { spawn as probe } from "cross-spawn";
import register from "../index";
import { streamViaCli } from "../src/provider";
vi.mock("cross-spawn", () => ({
  default: vi.fn(() => {
    throw Error("no turns");
  }),
  spawn: vi.fn(),
}));
vi.mock("../src/process-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/process-manager")>()),
  validateCliPresence: vi.fn(),
  validateCliAuth: vi.fn(),
}));
vi.mock("../src/provider", () => ({ streamViaCli: vi.fn() }));
vi.mock("@earendil-works/pi-ai/compat", () => ({
  registerApiProvider: vi.fn(),
}));

it("a pushed rate-limit event spawns no process, so nothing can outlive shutdown", async () => {
  process.env.PI_CLAUDE_TETHER_ACCOUNTS = "default";
  vi.mocked(probe).mockClear();
  const lifecycle = new EventEmitter(), events = new EventEmitter();
  let stream: any;
  const pi: any = {
    on: lifecycle.on.bind(lifecycle),
    events: { emit: events.emit.bind(events), on: (k: string, h: any) => { events.on(k, h); return () => events.off(k, h); } },
    registerTool: vi.fn(), registerCommand: vi.fn(), registerProvider: (_: any, p: any) => { stream = p.streamSimple; },
    appendEntry: vi.fn(),
  };
  register(pi);
  stream({}, { messages: [] }, {});
  const push = vi.mocked(streamViaCli).mock.calls.at(-1)![2]!.onRateLimit!;
  push({ rateLimitType: "five_hour", status: "allowed", utilization: 0.72 });
  await new Promise<void>((r) => setImmediate(r));
  expect(vi.mocked(probe)).not.toHaveBeenCalled();
  for (const handler of lifecycle.listeners("session_shutdown")) await handler({ type: "session_shutdown" }, {});
});
