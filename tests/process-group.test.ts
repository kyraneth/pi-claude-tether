/**
 * Process-group lifetime, on real processes.
 *
 * The "CLI" here is `sh`. Its descendant `sleep` inherits stdout and
 * so keeps the pipe open, the way a descendant of Claude Code can. Every
 * test checks what actually happened to the processes, never only that
 * a call returned.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

// The suite routes spawnGroupLeader to a cross-spawn mock when a file has one;
// this file has none, so it gets the real anchored spawn.
import {
  spawnGroupLeader,
  killProcessGroup,
  anchorPidOf,
  sentinelPidOf,
  exitObservedOf,
} from "../src/process-group";

const posix = process.platform !== "win32";
const anchorScript = join(
  dirname(fileURLToPath(import.meta.url)),
  "../src/process-group-anchor.cjs",
);

/** A CLI that prints, leaves a descendant holding stdout, then runs `tail`. */
function cli(tail: string): ChildProcess {
  return spawnGroupLeader("sh", ["-c", `echo before; sleep 1000 & echo $!; ${tail}`]);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const strays: number[] = [];
/** Once a pid is confirmed gone, cleanup must never signal that number. */
function forget(pid: number): true {
  for (let i = strays.indexOf(pid); i >= 0; i = strays.indexOf(pid)) strays.splice(i, 1);
  return true;
}

/** Gone: no such process, or a zombie its parent has yet to reap. */
async function gone(pid: number): Promise<boolean> {
  // Reaping is asynchronous; wait for it rather than guess a delay.
  for (;;) {
    let stat = "";
    try {
      stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)]).toString().trim();
    } catch {
      return forget(pid); // ps exits 1 when the pid does not exist
    }
    if (stat.startsWith("Z")) return forget(pid);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function groupOf(pid: number): number {
  return Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)]).toString().trim());
}

interface Outcome {
  out: string;
  exit: [number | null, NodeJS.Signals | null] | undefined;
  close: [number | null, NodeJS.Signals | null];
  errors: Error[];
}

/** Read everything, record exit and close, resolve at close. */
function settle(proc: ChildProcess): Promise<Outcome> {
  let out = "";
  let exit: Outcome["exit"];
  const errors: Error[] = [];
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.on("exit", (code: number | null, signal: NodeJS.Signals | null) => (exit = [code, signal]));
  proc.on("error", (e: Error) => errors.push(e));
  return new Promise((resolve) =>
    proc.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
      resolve({ out, exit, close: [code, signal], errors }),
    ),
  );
}

/** The descendant's pid, once the CLI has printed it and reported its own. */
async function descendantOf(proc: ChildProcess): Promise<number> {
  let seen = "";
  const ready = spawned(proc);
  const pid = await new Promise<number>((resolve) => {
    const onData = (d: Buffer) => {
      seen += d.toString();
      const m = /before\n(\d+)\n/.exec(seen);
      if (m) {
        proc.stdout!.off("data", onData);
        resolve(Number(m[1]));
      }
    };
    proc.stdout!.on("data", onData);
  });
  await ready;
  return pid;
}

function spawned(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => (proc.pid !== undefined ? resolve() : proc.once("spawn", () => resolve())));
}

afterEach(() => {
  // Only processes these tests started, by their own pids.
  for (const pid of strays.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  vi.restoreAllMocks();
});

describe.runIf(posix)("process group", () => {
  it("the anchor leads the group and the CLI runs inside it", async () => {
    const proc = cli("sleep 1000");
    const done = settle(proc);
    const descendant = await descendantOf(proc);
    strays.push(descendant);
    const anchor = anchorPidOf(proc)!;
    expect(anchor).toBeGreaterThan(1);
    expect(proc.pid).not.toBe(anchor);
    expect(groupOf(anchor)).toBe(anchor);
    expect(groupOf(proc.pid!)).toBe(anchor);
    expect(groupOf(descendant)).toBe(anchor);
    expect(groupOf(sentinelPidOf(proc)!)).toBe(anchor);
    expect(groupOf(anchor)).not.toBe(groupOf(process.pid));
    killProcessGroup(proc);
    await done;
  });

  it("a forced kill reaches a descendant holding stdout, so the pipe closes with its bytes", async () => {
    const proc = cli("echo tail; sleep 1000");
    const done = settle(proc);
    const descendant = await descendantOf(proc);
    strays.push(descendant);
    killProcessGroup(proc);
    const outcome = await done;
    expect(outcome.out).toContain("tail");
    expect(outcome.exit).toEqual([null, "SIGKILL"]);
    expect(outcome.close).toEqual([null, "SIGKILL"]);
    expect(await gone(descendant)).toBe(true);
    expect(await gone(anchorPidOf(proc)!)).toBe(true);
  });

  // Review round 1, blocker 2: the CLI exits cleanly by itself while its
  // descendant still holds stdout. On the earlier shape nothing was left to
  // kill, close never came and the turn had no terminal.
  it("a CLI that exits by itself still closes, though its descendant held stdout", async () => {
    const proc = cli("echo last; exit 0");
    const done = settle(proc);
    const descendant = await descendantOf(proc);
    strays.push(descendant);
    const outcome = await done;
    expect(outcome.out).toContain("last");
    expect(outcome.exit).toEqual([0, null]);
    expect(outcome.close).toEqual([0, null]);
    expect(await gone(descendant)).toBe(true);
  });

  // Review round 1, blocker 1: this process signalled a group after its
  // leader had been reaped. Now it never sends a group signal at all: the
  // anchor does, while it is alive, so the group can only be its own. Here
  // two CLIs exit together and both are killed from the first exit callback,
  // the batched-reap window the reviewer reproduced.
  it("this process never signals a group, even after the CLI has been reaped", async () => {
    const kill = vi.spyOn(process, "kill");
    const a = spawnGroupLeader("sh", ["-c", "exit 0"]);
    const b = spawnGroupLeader("sh", ["-c", "exit 0"]);
    const both = Promise.all([settle(a), settle(b)]);
    a.once("exit", () => {
      killProcessGroup(a);
      killProcessGroup(b);
    });
    const [oa, ob] = await both;
    killProcessGroup(a); // after close too
    killProcessGroup(b);
    expect(oa.close).toEqual([0, null]);
    // b may still have been running when a's callback killed it; either way
    // its own anchor ended it, and its group with it.
    expect([JSON.stringify([0, null]), JSON.stringify([null, "SIGKILL"])]).toContain(JSON.stringify(ob.close));
    expect(kill).not.toHaveBeenCalled();
    expect(await gone(anchorPidOf(a)!)).toBe(true);
    expect(await gone(anchorPidOf(b)!)).toBe(true);
  });

  it("the exit code and signal come from the anchor's report", async () => {
    // stdout closes first; the exit, with its code, comes later.
    const proc = spawnGroupLeader("sh", ["-c", "exec 1>&-; sleep 0.2; exit 3"]);
    const outcome = await settle(proc);
    expect(outcome.errors).toEqual([]);
    expect(outcome.exit).toEqual([3, null]);
    expect(outcome.close).toEqual([3, null]);
    expect(proc.exitCode).toBe(3);
  });

  it("a command that cannot start is an error, then close", async () => {
    const proc = spawnGroupLeader("pi-claude-tether-no-such-command", []);
    const outcome = await settle(proc);
    expect(outcome.errors.map((e) => (e as NodeJS.ErrnoException).code)).toEqual(["ENOENT"]);
    expect(await gone(anchorPidOf(proc)!)).toBe(true);
  });

  it("when the caller dies, the anchor tears the whole group down", async () => {
    // A stand-in caller holding the anchor's pipes, killed outright.
    const caller = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         const a = spawn(process.execPath, [${JSON.stringify(anchorScript)}, "sh", "-c", "sleep 1000 & echo $!; sleep 1000"],
           { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] });
         a.stdout.once("data", (d) => console.log(a.pid, String(d).trim()));`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const [anchor, descendant] = await new Promise<number[]>((resolve) =>
      caller.stdout!.once("data", (d: Buffer) => resolve(String(d).trim().split(/\s+/).map(Number))),
    );
    strays.push(anchor, descendant);
    expect(alive(descendant)).toBe(true);
    caller.kill("SIGKILL");
    await new Promise((resolve) => caller.once("close", resolve));
    expect(await gone(anchor)).toBe(true);
    expect(await gone(descendant)).toBe(true);
  });


  // Review round 2, blocker 1: the anchor killed on its own left the CLI and
  // a writer holding stdout alive, with nothing left to end the group.
  it("an anchor killed alone: its sentinel ends the group and close arrives with all output", async () => {
    const proc = cli("echo tail; sleep 1000");
    const done = settle(proc);
    const descendant = await descendantOf(proc);
    const cliPid = proc.pid!;
    const sentinel = sentinelPidOf(proc)!;
    strays.push(descendant, cliPid, sentinel);
    expect(groupOf(sentinel)).toBe(anchorPidOf(proc));
    process.kill(anchorPidOf(proc)!, "SIGKILL");
    const outcome = await done;
    expect(outcome.out).toContain("tail");
    expect(outcome.errors).toEqual([]);
    expect(outcome.exit).toBeUndefined();
    expect(outcome.close).toEqual([null, null]);
    expect(exitObservedOf(proc)).toBe(false);
    for (const pid of [descendant, cliPid, sentinel]) expect(await gone(pid)).toBe(true);
  });

  it("a sentinel killed alone: the anchor ends the group and reports the kill", async () => {
    const proc = cli("echo tail; sleep 1000");
    const done = settle(proc);
    const descendant = await descendantOf(proc);
    const cliPid = proc.pid!;
    strays.push(descendant, cliPid);
    process.kill(sentinelPidOf(proc)!, "SIGKILL");
    const outcome = await done;
    expect(outcome.out).toContain("tail");
    expect(outcome.errors).toEqual([]);
    expect(outcome.close).toEqual([null, "SIGKILL"]);
    expect(exitObservedOf(proc)).toBe(false);
    for (const pid of [descendant, cliPid, anchorPidOf(proc)!]) expect(await gone(pid)).toBe(true);
  });

  // The sentinel (and the anchor) ignore the graceful signals: a SIGINT to
  // the group leaves the CLI its own grace period, and its output is read.
  it("a SIGINT to the group leaves the CLI its grace, and what it writes then is read once", async () => {
    const proc = spawnGroupLeader("sh", [
      "-c",
      "trap 'sleep 0.3; echo graced; exit 0' INT; echo before; while :; do sleep 0.05; done",
    ]);
    let seen = "";
    const started = new Promise<void>((resolve) =>
      proc.stdout!.on("data", (d: Buffer) => {
        seen += d.toString();
        if (seen.includes("before")) resolve();
      }),
    );
    const done = settle(proc);
    await spawned(proc);
    await started;
    // The test owns this group and its anchor is alive.
    process.kill(-anchorPidOf(proc)!, "SIGINT");
    const outcome = await done;
    expect(outcome.out.match(/graced/g)).toEqual(["graced"]);
    expect(outcome.exit).toEqual([0, null]);
    expect(outcome.close).toEqual([0, null]);
    expect(exitObservedOf(proc)).toBe(true);
  });

  // Review round 2, blocker 2: losing the anchor published an error before
  // output still queued in the pipe was read, so its result went unbilled.
  it("output still queued when the anchor is lost is read before close, with no error first", async () => {
    const mark = join(mkdtempSync(join(tmpdir(), "pg-queued-")), "written");
    const proc = cli(`sleep 0.2; echo result-line; touch ${mark}; sleep 1000`);
    const errorsBeforeData: Error[] = [];
    const descendant = await descendantOf(proc);
    strays.push(descendant, proc.pid!);
    proc.stdout!.pause();
    // The CLI has written its result into the pipe, unread.
    while (!existsSync(mark)) await new Promise((r) => setTimeout(r, 20));
    let out = "";
    proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    proc.on("error", (e: Error) => errorsBeforeData.push(e));
    const closed = new Promise<void>((resolve) => proc.on("close", () => resolve()));
    process.kill(anchorPidOf(proc)!, "SIGKILL");
    expect(await gone(anchorPidOf(proc)!)).toBe(true);
    expect(await gone(descendant)).toBe(true);
    // Let the lost anchor's pipe closing be handled while stdout is held.
    await new Promise((r) => setTimeout(r, 50));
    expect(errorsBeforeData).toEqual([]);
    proc.stdout!.resume();
    await closed;
    expect(errorsBeforeData).toEqual([]);
    expect(out).toContain("result-line");
  });

  // Review round 2, blocker 3: a kill written after the anchor had exited
  // failed (EPIPE) and destroyed the unread exit report on the same socket.
  // Linux only: pidfd_open holds the event loop until the anchor has exited,
  // so its report is queued unread. The children here write nothing.
  it.runIf(process.platform === "linux")("an exit report already queued survives a kill sent after the anchor exited", async () => {
    const proc = spawnGroupLeader("sh", ["-c", "exit 3"]);
    const done = settle(proc);
    await spawned(proc);
    // Wait, holding the event loop, until the anchor has exited, so its exit
    // report is queued unread. The output here is a few bytes; nothing blocks.
    execFileSync("python3", [
      "-c",
      "import os,select,sys;select.select([os.pidfd_open(int(sys.argv[1]))],[],[])",
      String(anchorPidOf(proc)),
    ]);
    killProcessGroup(proc);
    const outcome = await done;
    expect(outcome.errors).toEqual([]);
    expect(outcome.exit).toEqual([3, null]);
    expect(outcome.close).toEqual([3, null]);
    expect(exitObservedOf(proc)).toBe(true);
  });

  it("a stand-in with a pid is only asked to kill itself, never signalled as a group", () => {
    const kill = vi.spyOn(process, "kill");
    const fake = { pid: 4242, spawnfile: "claude", exitCode: null, signalCode: null, kill: vi.fn() };
    killProcessGroup(fake as unknown as ChildProcess);
    expect(fake.kill).toHaveBeenCalledWith("SIGKILL");
    expect(kill).not.toHaveBeenCalled();
    const exited = { ...fake, exitCode: 0, kill: vi.fn() };
    killProcessGroup(exited as unknown as ChildProcess);
    expect(exited.kill).not.toHaveBeenCalled();
  });

  it("names the anchor only for a child it anchored", async () => {
    const proc = spawnGroupLeader("sh", ["-c", "exit 0"]);
    const done = settle(proc);
    await spawned(proc);
    expect(anchorPidOf(proc)).toBeGreaterThan(1);
    expect(anchorPidOf({ pid: 7 } as unknown as ChildProcess)).toBeUndefined();
    await done;
  });
});
