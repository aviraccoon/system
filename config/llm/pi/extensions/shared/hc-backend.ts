/**
 * hc backend: launches a command in an hc terminal parented to the calling
 * terminal, so it appears as a helper under the running agent terminal. Only hc
 * names, flags and detection live here.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TerminalBackend, TerminalLaunchRequest, TerminalLaunchResult } from "./terminal-backend";

export function hcRunArgs(request: TerminalLaunchRequest): string[] {
  return [
    "run",
    "--json",
    "--bg",
    "--rm",
    "--no-notify",
    "--name",
    request.label,
    "--cwd",
    request.cwd,
    request.command,
    ...request.args,
  ];
}

export function resolveHcBin(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  if (env.PI_HC_BIN) return env.PI_HC_BIN;
  const local = path.join(home, ".local", "bin", "hc");
  if (fs.existsSync(local)) return local;
  return "hc";
}

function parseTerminalAddress(stdout: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const address = (parsed as Record<string, unknown>).address;
      if (typeof address === "string") return address;
    }
  } catch {
    /* keep terminal undefined; the caller decides what a missing address means */
  }
  return undefined;
}

function hcRunError(error: Error, stdout: string, stderr: string): Error {
  const detail = stderr.trim() || stdout.trim();
  return new Error(`hc run failed: ${error.message}${detail ? `: ${detail}` : ""}`);
}

function terminalKill(hcBin: string, terminal: string): () => void {
  return () => {
    execFile(hcBin, ["kill", terminal], { env: process.env }, () => {});
  };
}

export function launchViaHc(
  hcBin: string,
  request: TerminalLaunchRequest,
  signal?: AbortSignal,
): Promise<TerminalLaunchResult> {
  return new Promise((resolve, reject) => {
    execFile(
      hcBin,
      hcRunArgs(request),
      { env: process.env, timeout: 30_000, maxBuffer: 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(hcRunError(error, stdout, stderr));
          return;
        }
        const terminal = parseTerminalAddress(stdout);
        resolve({ terminal, kill: terminal ? terminalKill(hcBin, terminal) : undefined });
      },
    );
  });
}

export const hcBackend: TerminalBackend = {
  name: "hc",
  detect: (env) => Boolean(env.HC_TERMINAL_ID),
  launch: (request, signal) => launchViaHc(resolveHcBin(), request, signal),
};
