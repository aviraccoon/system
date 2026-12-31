#!/usr/bin/env bun
/**
 * Build coverage/coverage-final.json for Fallow from coverage/lcov.info.
 *
 * The test run in mise check produces coverage/; this script hands it to Fallow
 * with function spans from Fallow's own health listing.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCoverage } from "./lib/coverage";

runCoverage(join(import.meta.dir, ".."), {
  read: (path) => readFileSync(path, "utf8"),
  write: (path, text) => writeFileSync(path, text),
  exec: (command, args, options) => execFileSync(command, args, options),
});
