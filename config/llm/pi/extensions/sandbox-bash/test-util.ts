/** Test helper: whether this process may apply a nested Seatbelt profile. */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SANDBOX_EXEC } from "./wrap";

export function nestable(): boolean {
  if (process.platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return false;
  const dir = mkdtempSync(join(tmpdir(), "sandbox-bash-nested-"));
  const profile = join(dir, "allow.sbpl");
  writeFileSync(profile, "(version 1)\n(allow default)\n");
  try {
    execFileSync(SANDBOX_EXEC, ["-f", profile, "/bin/sh", "-c", ":"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
