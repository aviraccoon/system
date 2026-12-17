/**
 * Child process inputs for subagent attempts: default extension names, resolved
 * extension arguments, environment and spawn options. Spawning and RPC remain
 * in rpc.ts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { encodeRoutePinEnv, ROUTER_PIN_ENV } from "../shared/route-pin";
import { BASH_SANDBOX_ENV } from "../shared/sandbox";
import type { AttemptTarget } from "./target";

/** Extensions every child loads. Router registers route providers and applies a
 * dispatch pin; RPC mode disables its startup pick. */
export const DEFAULT_SUBAGENT_EXTENSIONS = ["agents-loader", "permission-gate", "router"] as const;

/** Sandbox marker and route pin are per attempt; inherited values do not leak. */
export function childEnvironment(
  parentEnv: NodeJS.ProcessEnv,
  target?: Pick<AttemptTarget, "pin">,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...parentEnv, PI_SUBAGENT: "1" };
  delete env[BASH_SANDBOX_ENV];
  delete env[ROUTER_PIN_ENV];
  if (target?.pin) env[ROUTER_PIN_ENV] = encodeRoutePinEnv(target.pin);
  return env;
}

export function childExtensionNames(agentExtensions: readonly string[] = []): string[] {
  return [...new Set([...DEFAULT_SUBAGENT_EXTENSIONS, ...agentExtensions])];
}

export function extensionArgs(extensions: readonly string[], agentExtDir: string, cwd: string): string[] {
  const args: string[] = [];
  for (const ext of extensions) {
    let resolved: string | null = null;
    if (path.isAbsolute(ext)) {
      resolved = ext;
    } else {
      const asName = path.join(agentExtDir, ext);
      if (fs.existsSync(asName)) {
        resolved = asName;
      } else if (fs.existsSync(`${asName}.ts`)) {
        resolved = `${asName}.ts`;
      } else {
        const asDir = path.join(agentExtDir, ext, "index.ts");
        if (fs.existsSync(asDir)) {
          resolved = path.join(agentExtDir, ext);
        }
      }
      if (!resolved) {
        resolved = path.join(cwd, ext);
      }
    }
    if (fs.existsSync(resolved)) {
      args.push("--extension", resolved);
    }
  }
  return args;
}

export function spawnOptions(
  cwd: string,
  env: Record<string, string | undefined>,
): { cwd: string; shell: false; stdio: ["pipe", "pipe", "pipe"]; env: Record<string, string | undefined> } {
  return {
    cwd,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  };
}
