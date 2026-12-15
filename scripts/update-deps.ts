#!/usr/bin/env bun
/** Align tracked package type deps with the installed runtimes. */

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { depUpdateSpecs, discoverPackageRoots, readPackageTypeState, resolveNodeRuntime } from "./lib/dep-runtimes";

const root = join(import.meta.dir, "..");
const bun = process.versions.bun ?? null;
if (!bun) {
  console.error("error: cannot determine the bun runtime version");
  process.exit(1);
}
const lookup = await resolveNodeRuntime();
if (lookup.piNodePath && !lookup.runtime) {
  console.error(`error: cannot read a node version from pi's interpreter ${lookup.piNodePath}`);
  process.exit(1);
}
const nodeMajor = lookup.runtime?.major ?? null;
const nodeNote = lookup.runtime ? `node ${lookup.runtime.version} (pi)` : "pi absent, @types/node skipped";
console.log(`runtimes: bun ${bun}, ${nodeNote}`);

function run(cwd: string, cmd: string, args: string[]): void {
  const result = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (result.error) {
    console.error(`error: ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

for (const rel of discoverPackageRoots(root)) {
  const state = readPackageTypeState(root, rel);
  const specs = depUpdateSpecs(state.declared, { bun, nodeMajor });
  if (specs.length === 0) continue;
  console.log(`${rel}: bun add -d ${specs.join(" ")}`);
  run(join(root, rel), process.execPath, ["add", "-d", ...specs]);
}
