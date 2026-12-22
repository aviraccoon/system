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

/** Appended last; `sandbox-bash` loads first and sets the marker that makes this extension yield. */
export const SEQUENTIAL_BASH_EXTENSION = "sequential-bash";

function resolveExtensionPath(extension: string, agentExtDir: string, cwd: string): string {
  if (path.isAbsolute(extension)) return extension;
  const asName = path.join(agentExtDir, extension);
  if (fs.existsSync(asName)) return asName;
  if (fs.existsSync(`${asName}.ts`)) return `${asName}.ts`;
  const asDir = path.join(agentExtDir, extension, "index.ts");
  if (fs.existsSync(asDir)) return path.join(agentExtDir, extension);
  return path.join(cwd, extension);
}

function canonicalExtensionPath(extensionPath: string): string {
  let full = path.resolve(extensionPath);
  try {
    full = fs.realpathSync(full);
  } catch {
    /* keep the resolved path for an entry that does not exist yet */
  }
  return full
    .replace(/[\\/]index\.ts$/, "")
    .replace(/\.ts$/, "")
    .replace(/[\\/]index$/, "");
}

function extensionIdentity(extension: string, agentExtDir: string, cwd: string): string {
  return canonicalExtensionPath(resolveExtensionPath(extension, agentExtDir, cwd));
}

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

export function childExtensionNames(
  agentExtensions: readonly string[] | undefined,
  agentExtDir: string,
  cwd: string,
): string[] {
  // Appended last so sandbox-bash registers first; it sets the sandbox marker that sequential-bash
  // checks, and if it declines the marker stays unset and sequential-bash supplies the shell.
  const sequentialIdentity = extensionIdentity(SEQUENTIAL_BASH_EXTENSION, agentExtDir, cwd);
  const names = [...new Set([...DEFAULT_SUBAGENT_EXTENSIONS, ...(agentExtensions ?? [])])].filter((name) => {
    const identity = extensionIdentity(name, agentExtDir, cwd);
    return identity !== sequentialIdentity && path.basename(identity) !== SEQUENTIAL_BASH_EXTENSION;
  });
  names.push(SEQUENTIAL_BASH_EXTENSION);
  return names;
}

export function extensionArgs(extensions: readonly string[], agentExtDir: string, cwd: string): string[] {
  const args: string[] = [];
  for (const ext of extensions) {
    const resolved = resolveExtensionPath(ext, agentExtDir, cwd);
    if (fs.existsSync(resolved)) args.push("--extension", resolved);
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
