import { describe, expect, test } from "bun:test";
import { createClient, HarvestApiError } from "./api";

function fetchStub(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const r = responses.shift();
    if (!r) throw new Error("no stubbed response left");
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: r.headers,
    });
  }) as typeof fetch;
  return { impl, calls };
}

describe("createClient", () => {
  const auth = { token: "tok", accountId: "123" };

  test("sends auth headers and parses json", async () => {
    const { impl, calls } = fetchStub([{ status: 200, body: { id: 5, name: "A", email: "a@b.c" } }]);
    const client = createClient(auth, "ua", impl);
    const me = await client.me();
    expect(me.id).toBe(5);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers["Harvest-Account-Id"]).toBe("123");
    expect(headers["User-Agent"]).toBe("ua");
  });

  test("GET params become query string", async () => {
    const { impl, calls } = fetchStub([{ status: 200, body: { time_entries: [], total_pages: 1 } }]);
    const client = createClient(auth, "ua", impl);
    await client.timeEntries({ user_id: 7, is_running: true });
    const url = new URL(calls[0]?.url ?? "");
    expect(url.pathname).toBe("/v2/time_entries");
    expect(url.searchParams.get("user_id")).toBe("7");
    expect(url.searchParams.get("is_running")).toBe("true");
    expect(url.searchParams.get("per_page")).toBe("2000");
  });

  test("listAll honors a per_page override", async () => {
    const { impl, calls } = fetchStub([{ status: 200, body: { time_entries: [], total_pages: 1 } }]);
    const client = createClient(auth, "ua", impl);
    await client.timeEntries({ per_page: 50 });
    expect(new URL(calls[0]?.url ?? "").searchParams.get("per_page")).toBe("50");
  });

  test("paginates until total_pages", async () => {
    const page = (ids: number[]) => ({
      status: 200,
      body: { time_entries: ids.map((id) => ({ id })), total_pages: 2 },
    });
    const { impl } = fetchStub([page([1]), page([2])]);
    const client = createClient(auth, "ua", impl);
    const entries = await client.timeEntries({});
    expect(entries.map((e) => e.id)).toEqual([1, 2]);
  });

  test("restart PATCHes the restart endpoint", async () => {
    const { impl, calls } = fetchStub([{ status: 200, body: { id: 5, is_running: true } }]);
    const client = createClient(auth, "ua", impl);
    const entry = await client.restartEntry(5);
    expect(entry.id).toBe(5);
    expect(calls[0]?.init.method).toBe("PATCH");
    expect(new URL(calls[0]?.url ?? "").pathname).toBe("/v2/time_entries/5/restart");
  });

  test("error body becomes message; 429 includes retry hint", async () => {
    const { impl } = fetchStub([{ status: 422, body: { message: "bad request" } }]);
    const client = createClient(auth, "ua", impl);
    expect(client.me()).rejects.toThrow("bad request");

    const { impl: impl2 } = fetchStub([{ status: 429, body: {}, headers: { "Retry-After": "30" } }]);
    const client2 = createClient(auth, "ua", impl2);
    const err = await client2.me().catch((e) => e);
    expect(err).toBeInstanceOf(HarvestApiError);
    expect((err as HarvestApiError).retryAfter).toBe(30);
    expect((err as HarvestApiError).message).toContain("30s");
  });
});
