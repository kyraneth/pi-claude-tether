"use strict";
/**
 * Process-group anchor: the group leader that keeps the group's number ours.
 *
 * Started detached by process-group.ts, so it leads a new session and
 * process group. It starts the command inside that group on the anchor's
 * own fds 0-2 (the caller's pipes), then closes its copies, so the
 * command's stdin, stdout and stderr belong to the command alone.
 *
 * Two pipes to the caller, each used in one direction only, so a failed
 * write in one can never destroy unread data in the other:
 *   fd 3, anchor -> caller, one JSON report per line:
 *     {"pid":N,"sentinelPid":M}                    command started
 *     {"error":{code,errno,syscall,path,message}}  it could not start
 *     {"exit":code,"signal":name|null}             it exited (observed)
 *     {"exit":null,"signal":"SIGKILL","observed":false}
 *                                                  killed with the group
 *   fd 4, caller -> anchor, one command per line:
 *     "signal NAME"                                signal the command
 *
 * Teardown: when the command exits, is force-killed, or the caller goes
 * away (fd 4 ends), the anchor reports it and sends SIGKILL to its own
 * group, itself included. Every member, including a descendant that still
 * holds the command's stdout, dies with it, and bytes already written stay
 * readable in the pipe until EOF. The anchor is alive when it sends that
 * signal, so the group can only be its own.
 *
 * The sentinel covers the anchor's own death. It is a tiny shell in the
 * same group, reading a pipe from the anchor. If the anchor dies by any
 * means, including SIGKILL, that pipe reaches EOF and the sentinel kills
 * the group; it is a live member, so the group is still its own. It ignores
 * the graceful signals, so a SIGINT meant to give the command its grace
 * period does not end the group early. If the sentinel dies and the anchor
 * did not cause it, the anchor tears the group down. On any teardown the
 * sentinel dies with the group; an EOF on its stdin during teardown would
 * only group-kill members that were going anyway, which is the intended end.
 *
 * No dependencies beyond Node itself, so it can move with its module.
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");

const REPORTS = 3;
const COMMANDS = 4;
const SENTINEL = "trap '' INT TERM HUP; read _; kill -KILL 0";
const [command, ...args] = process.argv.slice(2);
let ending = false; // teardown begun, or the command's end reported

function report(message) {
  const line = Buffer.from(JSON.stringify(message) + "\n");
  let offset = 0;
  while (offset < line.length) {
    try {
      offset += fs.writeSync(REPORTS, line, offset);
    } catch (error) {
      if (error && error.code === "EAGAIN") continue;
      return; // The caller is gone; nobody is left to tell.
    }
  }
}

function teardown() {
  ending = true;
  try {
    process.kill(0, "SIGKILL");
  } catch {
    process.exit(1);
  }
}

// The command cannot survive a group kill; say so before the group goes.
function killGroup() {
  if (ending) return;
  report({ exit: null, signal: "SIGKILL", observed: false });
  teardown();
}

// The sentinel first, so the group never runs without it.
const sentinel = spawn("/bin/sh", ["-c", SENTINEL], { stdio: ["pipe", "ignore", "ignore"] });
sentinel.stdin.on("error", () => {});
sentinel.on("exit", () => {
  if (!ending) killGroup();
});
sentinel.on("error", () => {
  if (!ending) killGroup();
});

const child = spawn(command, args, { stdio: [0, 1, 2] });

// The command now holds the caller's pipes; the anchor must not, or EOF on
// stdout would wait for the anchor too. Reopen 0-2 on /dev/null so later
// descriptors never land on those numbers.
for (const [fd, flags] of [[0, "r"], [1, "w"], [2, "w"]]) {
  try {
    fs.closeSync(fd);
    fs.openSync("/dev/null", flags);
  } catch {
    // Already closed: nothing of the caller's is held.
  }
}

child.on("spawn", () => report({ pid: child.pid, sentinelPid: sentinel.pid }));
child.on("error", (error) => {
  if (ending) return;
  const { code, errno, syscall, path, message } = error;
  report({ error: { code, errno, syscall, path, message } });
  teardown();
});
child.on("exit", (code, signal) => {
  if (ending) return;
  report({ exit: code, signal });
  teardown();
});

function signalCommand(name) {
  if (ending) return;
  if (name === "SIGKILL") {
    killGroup();
    return;
  }
  try {
    child.kill(name);
  } catch {
    // Unknown signal name: nothing sent.
  }
}

const commands = new net.Socket({ fd: COMMANDS, readable: true, writable: false });
let pending = "";
commands.setEncoding("utf8");
commands.on("data", (chunk) => {
  pending += chunk;
  let newline;
  while ((newline = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, newline);
    pending = pending.slice(newline + 1);
    if (line.startsWith("signal ")) signalCommand(line.slice("signal ".length));
  }
});
// The caller is gone: nobody is left to read the command's output or settle
// its turn, so the group goes.
commands.on("end", killGroup);
commands.on("error", killGroup);

// Graceful signals sent to the group are the command's to handle within its
// grace period; its exit then ends the group. The anchor, like the sentinel,
// must not end the group early on them.
for (const name of ["SIGTERM", "SIGHUP", "SIGINT"]) {
  process.on(name, () => {});
}
