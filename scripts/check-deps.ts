#!/usr/bin/env bun
/** Fail when tracked package type deps do not match the installed runtimes. */

import { join } from "node:path";
import {
  checkPackageTypeDeps,
  discoverPackageRoots,
  readPackageTypeState,
  resolveNodeRuntime,
} from "./lib/dep-runtimes";

const root = join(import.meta.dir, "..");
const bun = process.versions.bun ?? null;
const lookup = await resolveNodeRuntime();
const states = discoverPackageRoots(root).map((rel) => readPackageTypeState(root, rel));
const issues = checkPackageTypeDeps(states, {
  bun,
  node: lookup.runtime,
  piNodePath: lookup.piNodePath,
});

if (issues.length > 0) {
  for (const issue of issues) console.error(`error: ${issue.message}`);
  process.exit(1);
}
const nodeNote = lookup.runtime ? `node ${lookup.runtime.version}` : "pi absent, node check skipped";
console.log(`deps match runtimes (bun ${bun}, ${nodeNote})`);
