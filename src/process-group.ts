/**
 * Process-group lifetime for a spawned CLI.
 *
 * A kill aimed at the CLI's PID leaves its descendants alive. A descendant
 * that inherited the CLI's stdout keeps that pipe open, so the reader never
 * sees EOF and whoever waits for the CLI's close waits for ever. Signalling
 * the whole group would fix that, but a group's number stays reserved only
 * while one of its members is alive. Once the CLI leader exits, a negative
 * PID sent from here could reach somebody else's group.
 *
 * So the group has an anchor (process-group-anchor.cjs) as its leader. The
 * anchor starts the CLI inside the group on the caller's three pipes. It
 * reports the CLI's pid, exit code and signal on a fourth pipe and takes
 * commands on a fifth; when the CLI exits it kills its own group, itself
 * included. A sentinel in the group kills it if the anchor itself dies,
 * so no member outlives a lost anchor. This process never
 * sends a group signal; only the anchor and its sentinel do, each as a live
 * member signalling its own group. Bytes the CLI wrote before that stay readable until
 * EOF.
 *
 * The caller gets a ChildProcess-shaped object for the CLI itself: its pipes,
 * its pid, and its exit code and signal, taken only from the anchor's
 * reports. `anchorPidOf` names the anchor for logs.
 *
 * Self-contained on purpose: no tether imports, so it can move into a shared
 * package unchanged, together with the anchor script beside it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const posix = process.platform !== "win32";

function anchorScript(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "process-group-anchor.cjs");
}

interface Report {
  pid?: number;
  sentinelPid?: number;
  error?: { code?: string; errno?: number; syscall?: string; path?: string; message?: string };
  exit?: number | null;
  signal?: NodeJS.Signals | null;
  observed?: boolean;
}

/** The CLI as seen through its anchor. */
class AnchoredChild extends EventEmitter {
  pid: number | undefined = undefined;
  readonly anchorPid: number | undefined;
  /** The anchor's sentinel, once the start report names it. */
  sentinelPid: number | undefined = undefined;
  /**
   * False when the CLI's own exit was not observed: the anchor killed the
   * group (signalCode SIGKILL, inferred) or was itself lost (both null).
   * The exit code is then unknown, not zero.
   */
  exitObserved = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdio: [Writable, Readable, Readable];
  readonly spawnfile: string;
  readonly spawnargs: string[];

  private readonly anchor: ChildProcess;
  private readonly reports: Readable;
  private readonly commands: Writable;
  private ended = false; // exit, a start failure, or a lost anchor
  private closed = false;
  private openStreams = 2;

  constructor(anchor: ChildProcess, command: string, args: readonly string[]) {
    super();
    this.anchor = anchor;
    this.anchorPid = anchor.pid;
    this.stdin = anchor.stdin!;
    this.stdout = anchor.stdout!;
    this.stderr = anchor.stderr!;
    this.stdio = [this.stdin, this.stdout, this.stderr];
    this.spawnfile = command;
    this.spawnargs = [command, ...args];
    // One direction each: a failed command write (EPIPE once the anchor has
    // gone) must never destroy a report still waiting to be read.
    this.reports = anchor.stdio[3] as Readable;
    this.commands = anchor.stdio[4] as Writable;
    this.commands.on("error", () => {});

    let pending = "";
    this.reports.setEncoding("utf8");
    this.reports.on("data", (chunk: string) => {
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          this.onReport(JSON.parse(line) as Report);
        } catch {
          // Not a report; the anchor writes nothing else.
        }
      }
    });
    this.reports.on("error", () => {});
    // The reports pipe closes when the anchor exits. Without an exit report
    // first, the anchor was lost and its sentinel has killed the group. That
    // is not an error to publish now: output the CLI wrote may still be
    // queued, and its result must be read and billed. Close follows once
    // stdout and stderr have closed, with the exit recorded as unobserved.
    this.reports.on("close", () => {
      if (this.ended) return;
      this.ended = true;
      this.exitObserved = false;
      this.maybeClose();
    });
    anchor.on("error", (error) => {
      if (this.ended) return;
      this.ended = true;
      this.emit("error", error);
      this.maybeClose();
    });
    for (const stream of [this.stdout, this.stderr]) {
      stream.on("close", () => {
        this.openStreams--;
        this.maybeClose();
      });
    }
  }

  private onReport(report: Report): void {
    if (typeof report.pid === "number") {
      this.pid = report.pid;
      if (typeof report.sentinelPid === "number") this.sentinelPid = report.sentinelPid;
      this.emit("spawn");
      return;
    }
    if (this.ended) return;
    if (report.error) {
      this.ended = true;
      const { message, ...fields } = report.error;
      this.emit("error", Object.assign(new Error(message ?? "spawn failed"), fields));
      this.maybeClose();
      return;
    }
    if ("exit" in report) {
      this.ended = true;
      this.exitObserved = report.observed !== false;
      this.exitCode = report.exit ?? null;
      this.signalCode = report.signal ?? null;
      this.emit("exit", this.exitCode, this.signalCode);
      this.maybeClose();
    }
  }

  /** Like ChildProcess 'close': the CLI has ended and its output is drained. */
  private maybeClose(): void {
    if (this.closed || !this.ended || this.openStreams > 0) return;
    this.closed = true;
    // Releasing the anchor is the last act: the group has been torn down
    // (or the anchor is gone) and stdout has closed.
    this.commands.destroy();
    this.reports.destroy();
    this.emit("close", this.exitCode, this.signalCode);
  }

  /** Signal the CLI. SIGKILL also ends the rest of its group. */
  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.ended || this.commands.destroyed) return false;
    const name = typeof signal === "number" ? signalName(signal) : signal;
    if (!name) return false;
    this.commands.write(`signal ${name}\n`);
    this.killed = true;
    return true;
  }

  ref(): void {
    this.anchor.ref();
  }

  unref(): void {
    this.anchor.unref();
  }
}

function signalName(signal: number): NodeJS.Signals | undefined {
  for (const [name, value] of Object.entries(constants.signals)) {
    if (value === signal) return name as NodeJS.Signals;
  }
  return undefined;
}

export interface GroupSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Start `command` in a process group of its own, anchored as described above.
 * stdin, stdout and stderr are always pipes. On Windows, which has no process
 * groups in this sense, it is an ordinary spawn.
 */
export function spawnGroupLeader(
  command: string,
  args: readonly string[],
  options: GroupSpawnOptions = {},
): ChildProcess {
  if (!posix) {
    return spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
  }
  const anchor = spawn(process.execPath, [anchorScript(), command, ...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  return new AnchoredChild(anchor, command, args) as unknown as ChildProcess;
}

/**
 * Forcefully end a child and, when it was started by `spawnGroupLeader`,
 * everything in its group. Any other child gets an ordinary kill, and one
 * that has already exited is left alone: its PID may have been reused.
 */
export function killProcessGroup(proc: ChildProcess): void {
  if (proc instanceof AnchoredChild) {
    proc.kill("SIGKILL");
    return;
  }
  // Loose: undefined means "has not exited" on stream wrappers and stand-ins.
  if (proc.exitCode != null || proc.signalCode != null) return;
  proc.kill("SIGKILL");
}

/** The anchor's pid for a child started by `spawnGroupLeader`, for logs. */
export function anchorPidOf(proc: ChildProcess): number | undefined {
  return proc instanceof AnchoredChild ? proc.anchorPid : undefined;
}

/** The sentinel's pid, once the CLI has started, for logs. */
export function sentinelPidOf(proc: ChildProcess): number | undefined {
  return proc instanceof AnchoredChild ? proc.sentinelPid : undefined;
}

/**
 * False only when an anchored CLI's own exit was not observed: its group
 * was force-killed or its anchor was lost, so its exit code is unknown.
 * True for every other child, including one that never started.
 */
export function exitObservedOf(proc: ChildProcess): boolean {
  return proc instanceof AnchoredChild ? proc.exitObserved : true;
}
