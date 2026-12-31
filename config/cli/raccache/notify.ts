// Best-effort push notification through ntfy. A failed notification never fails
// the run, but it is reported to the log: silence has to keep meaning "nothing
// to report", not "the report could not be sent".

import { existsSync, readFileSync } from "node:fs";
import { type NtfyFetcher, type NtfyResponse, ntfyUrl, sendNtfy } from "../../llm/pi/extensions/shared/ntfy";

export interface NotifyOptions {
  title: string;
  message: string;
  priority?: "default" | "high";
  tags?: string;
  timeoutMs?: number;
  /** Topic or URL, e.g. from the secrets env file; the file is the fallback. */
  url?: string;
}

export type NotifyResult = NtfyResponse;

/** Where a notification would go: the configured value first, else the file. */
export function resolveNtfyUrl(ntfyFile: string, url?: string): string | undefined {
  if (url?.trim()) return ntfyUrl(url);
  if (!existsSync(ntfyFile)) return undefined;
  return ntfyUrl(readFileSync(ntfyFile, "utf8").split("\n")[0]);
}

export async function notify(ntfyFile: string, options: NotifyOptions, fetcher: NtfyFetcher): Promise<NotifyResult> {
  const url = resolveNtfyUrl(ntfyFile, options.url);
  if (!url) return { sent: false, reason: "no ntfy URL configured" };
  return sendNtfy(
    url,
    {
      title: options.title,
      body: options.message,
      priority: options.priority,
      tags: options.tags ?? "floppy_disk",
      timeoutMs: options.timeoutMs ?? 10_000,
    },
    fetcher,
  );
}
