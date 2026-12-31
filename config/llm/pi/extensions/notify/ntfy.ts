/**
 * Best-effort push through ntfy. A failed push never fails a run; the caller
 * turns the first failure into a toast so a broken topic is not silent.
 *
 * The configured value may be a full URL or a bare topic, which is read as an
 * ntfy.sh topic: a topic is what a secret holds, and a URL is what a local file
 * may hold when the server is self-hosted. Anything that cannot be read or sent
 * stays a no-op.
 */

import { existsSync, readFileSync } from "node:fs";
import { type NtfyFetcher, type NtfyResponse, ntfyUrl, sendNtfy } from "../shared/ntfy";
import { expandTilde } from "../shared/paths";

export interface PushOptions {
  title: string;
  body: string;
  priority?: "default" | "high";
  tags?: string;
  timeoutMs?: number;
}

export type PushResult = NtfyResponse;

/** The one collaborator worth injecting: a fetcher that fails with the URL in
 * its message is how the leak guard in `shared/ntfy.ts` gets a pin that can fail. */
export type Fetcher = NtfyFetcher;

/** The configured value first, then the machine-local file that holds a topic. */
export function resolveNtfyUrl(configured: string | undefined, file: string): string | undefined {
  if (configured?.trim()) return ntfyUrl(configured);
  const path = expandTilde(file);
  if (!existsSync(path)) return undefined;
  try {
    return ntfyUrl(readFileSync(path, "utf8").split("\n")[0]);
  } catch {
    // An unreadable path configures nothing; a push must never throw.
    return undefined;
  }
}

export async function push(url: string, options: PushOptions, fetcher: Fetcher): Promise<PushResult> {
  return sendNtfy(
    url,
    {
      title: options.title,
      body: options.body,
      priority: options.priority,
      tags: options.tags ?? "robot",
      timeoutMs: options.timeoutMs ?? 5_000,
    },
    fetcher,
  );
}
