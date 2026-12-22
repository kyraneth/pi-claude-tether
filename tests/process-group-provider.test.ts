/**
 * The anchored process group through the real provider path, with no mocks:
 * streamViaCli -> spawnClaude -> anchor -> an offline stand-in CLI
 * (tests/fixtures/anchored-claude/claude) that leaves a descendant holding
 * stdout. During retirement the CLI writes a result with known usage, then
 * either the anchor or the sentinel is killed on its own. The group must
 * still end, the turn must carry that usage exactly once, and retirement
 * must resolve.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Model } from "@earendil-works/pi-ai";

import { streamViaCli } from "../src/provider";
import { retireAllCliProcesses } from "../src/cli-process";
import { flushRequestLedger } from "../src/request-ledger";

const posix = process.platform !== "win32";
const fixtureBin = join(dirname(fileURLToPath(import.meta.url)), "fixtures/anchored-claude");

const model = {
  id: "claude-opus-5",
  name: "Claude Opus 5",
  api: "pi-claude-tether",
  provider: "pi-claude-tether",
  reasoning: true,
  input: ["text"],
  cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
} as unknown as Model<"pi-claude-tether">;

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  args: string;
}

function table(): Proc[] {
  return execFileSync("ps", ["-eo", "pid=,ppid=,pgid=,args="])
    .toString()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length >= 4)
    .map(([pid, ppid, pgid, ...args]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      args: args.join(" "),
    }));
}

/** Members of a group, ignoring zombies is not needed: killed ones are reaped by init. */
function group(pgid: number): Proc[] {
  return table().filter((p) => p.pgid === pgid);
}

async function until(path: string): Promise<string> {
  while (!existsSync(path)) await new Promise((r) => setTimeout(r, 20));
  return readFileSync(path, "utf8");
}

async function groupGone(pgid: number): Promise<void> {
  while (group(pgid).length > 0) await new Promise((r) => setTimeout(r, 20));
}

const saved = { PATH: process.env.PATH, dir: process.env.ANCHORED_FIXTURE_DIR };
// Fixture processes a failed test left alive. Killed only while /proc still
// shows the fixture's own command line, so a reused pid is never signalled.
const started: number[] = [];
afterEach(async () => {
  const killed: number[] = [];
  for (const pid of started.splice(0)) {
    let cmdline = "";
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      continue;
    }
    if (cmdline.includes("fixtures/anchored-claude/claude")) {
      process.kill(pid, "SIGKILL");
      killed.push(pid);
    }
  }
  // Let a leaked process close here, not during the next test, whose own
  // shutdown retirement would otherwise share its lifecycle.
  if (killed.length) await retireAllCliProcesses("test_cleanup");
  process.env.PATH = saved.PATH;
  if (saved.dir === undefined) delete process.env.ANCHORED_FIXTURE_DIR;
  else process.env.ANCHORED_FIXTURE_DIR = saved.dir;
});

describe.runIf(posix)("anchored CLI through the provider", () => {
  for (const victim of ["anchor", "sentinel"] as const) {
    it(`killing only the ${victim} during retirement: group gone, usage once, retirement resolves`, async () => {
      const marks = mkdtempSync(join(tmpdir(), "pg-provider-"));
      process.env.ANCHORED_FIXTURE_DIR = marks;
      process.env.PATH = `${fixtureBin}:/usr/bin:/bin`;

      const stream = streamViaCli(
        model,
        { messages: [{ role: "user", content: "fixture", timestamp: Date.now() }] } as never,
        { sessionId: `pg-provider-${victim}` } as never,
      );
      let terminals = 0;
      const events = (async () => {
        for await (const e of stream) if (e.type === "done" || e.type === "error") terminals++;
      })();

      const { cli, descendant } = JSON.parse(await until(join(marks, "ready"))) as {
        cli: number;
        descendant: number;
      };
      started.push(cli, descendant);
      const anchor = table().find((p) => p.pid === cli)!.ppid;
      const sentinel = table().find((p) => p.ppid === anchor && p.args.startsWith("/bin/sh -c "))!.pid;
      const before = group(anchor).map((p) => p.pid);
      expect(before).toEqual(expect.arrayContaining([anchor, sentinel, cli, descendant]));

      const retirement = retireAllCliProcesses("session_shutdown");
      await until(join(marks, "tail"));
      process.kill(victim === "anchor" ? anchor : sentinel, "SIGKILL");

      const result = await stream.result();
      await retirement;
      await events;
      await groupGone(anchor);

      expect(group(anchor)).toEqual([]);
      expect(terminals).toBe(1);
      expect(result.usage.input).toBe(51);
      expect(result.usage.output).toBe(22);

      // Logs name all three processes, labelled, and say the exit went unseen.
      await flushRequestLedger();
      const rows = readFileSync(join(process.env.XDG_STATE_HOME!, "pi-claude-tether/retire.log"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((row) => row.anchorPid === anchor);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some((row) => row.pid === cli && row.sentinelPid === sentinel)).toBe(true);
      expect(rows.find((row) => row.type === "process_exit")).toMatchObject({ exitObserved: false });
    });
  }
});
