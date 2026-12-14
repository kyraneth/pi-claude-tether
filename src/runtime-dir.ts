import { existsSync } from "node:fs";
import { createRuntimeDirectory } from "pi-tether-core/runtime";
export { RUNTIME_FILE_MODE, HANDOFF_SOCKET_NAME } from "pi-tether-core/runtime";

const runtime = createRuntimeDirectory("pi-claude-");
export const {
  existingRuntimeDir,
  cleanupRuntimeDir,
  resetRuntimeDirForTests,
} = runtime;

/** Name the failing boundary without claiming an unrelated login is broken. */
export function runtimeDir(): string {
  try {
    return runtime.runtimeDir();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Claude tether runtime directory unavailable: ${detail}. Check TMPDIR and XDG_RUNTIME_DIR and the sandbox write grants.`,
      { cause: error },
    );
  }
}

/**
 * The runtime directory this process created, when something has since
 * deleted it (for example during temporary directory cleanup). Every handoff
 * through its socket then fails with "pi is not reachable".
 */
export function removedRuntimeDir(): string | undefined {
  const dir = existingRuntimeDir();
  return dir && !existsSync(dir) ? dir : undefined;
}

export function runtimeFile(name: string): string {
  // Ensure allocation failures get the same diagnostic on every entry path.
  runtimeDir();
  return runtime.runtimeFile(name);
}
