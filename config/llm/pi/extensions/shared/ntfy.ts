// POST a notification to an ntfy URL; never throws, and keeps the URL out of the failure reason.

export type NtfyFetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface NtfyRequest {
  title: string;
  body: string;
  priority?: "default" | "high";
  tags: string;
  timeoutMs: number;
}

export interface NtfyResponse {
  sent: boolean;
  reason?: string;
}

export function ntfyUrl(raw?: string): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://ntfy.sh/${value}`;
}

export async function sendNtfy(url: string, request: NtfyRequest, fetcher: NtfyFetcher): Promise<NtfyResponse> {
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: {
        Title: request.title,
        Priority: request.priority ?? "default",
        Tags: request.tags,
      },
      body: request.body,
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    if (!response.ok) return { sent: false, reason: `ntfy replied ${response.status}` };
    return { sent: true };
  } catch (error) {
    // Anyone holding the topic can read it, so keep it out of the log.
    const detail = (error instanceof Error ? error.message : String(error)).replaceAll(url, "<ntfy>");
    return { sent: false, reason: detail };
  }
}
