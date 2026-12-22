/**
 * Keep cross-spawn as the one place tests fake the CLI.
 *
 * On POSIX, spawnClaude starts the CLI through process-group.ts, which spawns
 * an anchor with node:child_process rather than through cross-spawn. Most
 * test files fake the CLI by mocking cross-spawn. When a file has done so,
 * route the group spawn to that mock with the CLI's own command and
 * arguments, so those fakes and their assertions keep working. A file that
 * has not mocked cross-spawn gets the real anchored spawn.
 */
import { vi } from "vitest";

vi.mock("../src/process-group", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/process-group")>();
  type Spawn = typeof import("node:child_process").spawn;
  const used = ((await import("cross-spawn")) as unknown as { default: Spawn }).default;
  const real = (await vi.importActual<{ default: Spawn }>("cross-spawn")).default;
  return {
    ...actual,
    spawnGroupLeader: (
      command: string,
      args: readonly string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
    ) =>
      used === real
        ? actual.spawnGroupLeader(command, args, options)
        : used(command, [...args], { stdio: ["pipe", "pipe", "pipe"], ...options }),
  };
});
