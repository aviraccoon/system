import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as oc from "./or-catalog";

// The cache dir is read per call, so the override only has to be set before the
// first cache operation.
let cacheDir = "";

beforeAll(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "or-catalog-test-"));
  process.env.OR_CATALOG_CACHE_DIR = cacheDir;
});

afterAll(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  delete process.env.OR_CATALOG_CACHE_DIR;
});

const silentLog = { info: () => {}, warn: () => {} };

function endpoint(over: Partial<oc.OREndpoint> = {}): oc.OREndpoint {
  return {
    name: "Acme | acme/model-a",
    model_id: "acme/model-a",
    provider_name: "Acme",
    tag: "acme/fp8",
    quantization: "fp8",
    status: 0,
    context_length: 1_048_576,
    is_byok: false,
    pricing: { prompt: "0.0000003", completion: "0.0000012" },
    throughput_last_30m: null,
    latency_last_30m: null,
    uptime_last_5m: 100,
    uptime_last_30m: 100,
    uptime_last_1d: 99.9,
    ...over,
  };
}

describe("catalog row validation", () => {
  test("accepts a row with a tag and a string prompt price", () => {
    expect(oc.catalogRowOk(endpoint())).toBe(true);
  });

  test("rejects rows missing a tag or a prompt price", () => {
    expect(oc.catalogRowOk(null)).toBe(false);
    expect(oc.catalogRowOk("acme/fp8")).toBe(false);
    expect(oc.catalogRowOk({ tag: "acme/fp8" })).toBe(false);
    expect(oc.catalogRowOk({ tag: "acme/fp8", pricing: { prompt: 3 } })).toBe(false);
  });

  test("a payload is only usable when non-empty and every row is well formed", () => {
    expect(oc.isZdrPayload([endpoint()])).toBe(true);
    expect(oc.isZdrPayload([])).toBe(false);
    expect(oc.isZdrPayload({ endpoints: [endpoint()] })).toBe(false);
    expect(oc.isZdrPayload([endpoint(), { tag: "x" }])).toBe(false);
  });
});

describe("ZDR eligibility", () => {
  test("indexes (model_id, tag) pairs, bare tags, and endpoints by model", () => {
    const catalog = oc.buildZdrCatalog([
      endpoint(),
      endpoint({ model_id: undefined, tag: "ionstream" }),
      endpoint({ model_id: "acme/model-a", tag: "acme/fp8", provider_name: "Acme" }),
    ]);
    expect(catalog.zdr.has("acme/model-a|acme/fp8")).toBe(true);
    expect(catalog.tags.has("ionstream")).toBe(true);
    expect(catalog.byModel.get("acme/model-a")).toHaveLength(2);
    expect(catalog.byModel.has("undefined")).toBe(false);
    expect(catalog.endpoints).toHaveLength(3);
  });

  test("matches an exact (model_id, tag) pair", () => {
    const catalog = oc.buildZdrCatalog([endpoint()]);
    expect(oc.isZdrEndpoint(catalog, endpoint())).toBe(true);
  });

  test("falls back to the bare tag when the row carries no model_id", () => {
    const catalog = oc.buildZdrCatalog([endpoint({ model_id: undefined, tag: "ionstream" })]);
    expect(oc.isZdrEndpoint(catalog, endpoint({ model_id: undefined, tag: "ionstream" }))).toBe(true);
  });

  test("the tag fallback also matches when the model_id is absent from the list", () => {
    // Documented consequence of the fallback: /endpoints/zdr omits model_id on
    // some rows, so a tag hit counts even for a model the list does not name.
    const catalog = oc.buildZdrCatalog([endpoint({ model_id: undefined, tag: "acme/fp8" })]);
    expect(oc.isZdrEndpoint(catalog, endpoint({ model_id: "acme/model-a", tag: "acme/fp8" }))).toBe(true);
  });

  test("does not match an unrelated tag", () => {
    const catalog = oc.buildZdrCatalog([endpoint()]);
    expect(oc.isZdrEndpoint(catalog, endpoint({ model_id: "x/y", tag: "other/fp8" }))).toBe(false);
  });
});

describe("fetchProviders", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    rmSync(join(oc.cacheDir(), "or-providers.json"), { force: true });
  });

  test("fetches the provider list, caches it, and serves the cache without a request", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({
          data: [{ name: "Acme", slug: "acme", headquarters: "DE", datacenters: ["DE", "FR"] }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const fetched = await oc.fetchProviders({ log: silentLog });
    expect(fetched).toEqual([{ name: "Acme", slug: "acme", headquarters: "DE", datacenters: ["DE", "FR"] }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEndWith("/api/v1/providers");

    const cached = await oc.fetchProviders({ log: silentLog });
    expect(cached).toEqual(fetched);
    expect(calls).toHaveLength(1);
  });

  test("fresh bypasses the cached copy", async () => {
    oc.writeCache("or-providers", { providers: [{ name: "Cached", slug: "cached" }] });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ name: "Live", slug: "live" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const providers = await oc.fetchProviders({ log: silentLog, fresh: true });
    expect(calls).toBe(1);
    expect(providers).toEqual([{ name: "Live", slug: "live" }]);
  });

  test("an unusable cached payload is refetched", async () => {
    oc.writeCache("or-providers", { providers: [{ name: "No slug" }] });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ name: "Live", slug: "live" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await oc.fetchProviders({ log: silentLog })).toEqual([{ name: "Live", slug: "live" }]);
    expect(calls).toBe(1);
  });

  test("forwards the abort signal to every catalogue fetch", async () => {
    const controller = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/endpoints/zdr")
        return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === "/api/v1/providers")
        return new Response(JSON.stringify({ data: [{ name: "Acme", slug: "acme" }] }), { status: 200 });
      return new Response(JSON.stringify({ data: { id: "acme/model-a", name: "A", endpoints: [endpoint()] } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    await oc.fetchZdrCatalog({ key: "k", fresh: true, log: silentLog, signal: controller.signal });
    await oc.fetchProviders({ fresh: true, log: silentLog, signal: controller.signal });
    await oc.fetchModelEndpoints("acme/model-a", { fresh: true, log: silentLog, signal: controller.signal });
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal === controller.signal)).toBe(true);
  });

  test("every failure mode warns and degrades to no providers", async () => {
    const failureModes: Array<{ name: string; fetch: typeof fetch; match: string }> = [
      {
        name: "network",
        fetch: (async () => {
          throw new Error("offline");
        }) as unknown as typeof fetch,
        match: "could not fetch /providers (network)",
      },
      {
        name: "HTTP",
        fetch: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
        match: "/providers failed (HTTP 503)",
      },
      {
        name: "non-JSON",
        fetch: (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch,
        match: "/providers returned non-JSON",
      },
      {
        name: "unexpected payload",
        fetch: (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch,
        match: "/providers returned an unexpected payload",
      },
    ];
    for (const mode of failureModes) {
      globalThis.fetch = mode.fetch;
      const warnings: string[] = [];
      const providers = await oc.fetchProviders({
        fresh: true,
        log: { info: () => {}, warn: (message) => warnings.push(message) },
      });
      expect(providers).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(mode.match);
    }
  });
});

describe("pickRoutable", () => {
  test("drops endpoints whose status is not 0", () => {
    const up = endpoint();
    const down = endpoint({ provider_name: "Beta", tag: "beta/fp8", status: 1 });
    expect(oc.pickRoutable([up, down], oc.buildZdrCatalog([]))).toEqual([up]);
  });

  test("keeps every up endpoint when the ZDR list did not load", () => {
    const a = endpoint();
    const b = endpoint({ provider_name: "Beta", tag: "beta/fp8" });
    expect(oc.pickRoutable([a, b], oc.buildZdrCatalog([]))).toHaveLength(2);
  });

  test("filters by ZDR eligibility once the list has rows", () => {
    const eligible = endpoint();
    const other = endpoint({ provider_name: "Other", tag: "other/fp8" });
    const catalog = oc.buildZdrCatalog([eligible]);
    expect(oc.pickRoutable([eligible, other], catalog)).toEqual([eligible]);
  });
});

describe("providerSlug", () => {
  test("takes the slug from the tag's first segment", () => {
    expect(oc.providerSlug(endpoint({ provider_name: "OpenInference", tag: "open-inference/fp4" }))).toBe(
      "open-inference",
    );
    expect(oc.providerSlug(endpoint({ provider_name: "BaseTen", tag: "baseten" }))).toBe("baseten");
  });

  test("falls back to a slugified display name", () => {
    expect(oc.providerSlug(endpoint({ provider_name: "OpenInference", tag: "" }))).toBe("openinference");
    expect(oc.providerSlug(endpoint({ provider_name: "Sail Research", tag: "" }))).toBe("sail-research");
  });
});

describe("file cache", () => {
  test("round-trips a payload", () => {
    oc.writeCache("round-trip", { model_id: "acme/x" });
    expect(oc.readCache<{ model_id: string }>("round-trip")).toEqual({ model_id: "acme/x" });
    expect(join(oc.cacheDir(), "round-trip.json").startsWith(cacheDir)).toBe(true);
  });

  test("a missing entry reads as null", () => {
    expect(oc.readCache("never-written")).toBeNull();
  });

  test("an entry older than its ttl reads as null, and one inside it reads back", () => {
    oc.writeCache("stale", { v: 1 });
    // utimesSync stores whole seconds, so the ttl must not sit on the age.
    const stamp = Date.now() / 1000 - 60 * 60;
    utimesSync(join(oc.cacheDir(), "stale.json"), stamp, stamp);
    expect(oc.readCache("stale", 60 * 15 * 1000)).toBeNull();
    expect(oc.readCache<{ v: number }>("stale", 60 * 120 * 1000)).toEqual({ v: 1 });
  });

  test("reports an entry's age, and nothing for an absent one", () => {
    expect(oc.cacheAgeMs("never-written")).toBeUndefined();
    oc.writeCache("aged", { v: 1 });
    const age = oc.cacheAgeMs("aged");
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60_000);
  });

  test("an entry stamped in the future reads as zero age, not a negative one", () => {
    oc.writeCache("future", { v: 1 });
    const stamp = Date.now() / 1000 + 60;
    utimesSync(join(oc.cacheDir(), "future.json"), stamp, stamp);
    expect(oc.cacheAgeMs("future")).toBe(0);
  });
});

describe("fetchZdrCatalog", () => {
  test("serves the cached catalog without a credential", async () => {
    oc.writeCache("or-zdr-endpoints", { endpoints: [endpoint()] });
    const warnings: string[] = [];
    const catalog = await oc.fetchZdrCatalog({
      log: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    expect(catalog.zdr.has("acme/model-a|acme/fp8")).toBe(true);
    expect(warnings).toEqual([]);
  });

  test("fresh skips the cached copy rather than serving it", async () => {
    oc.writeCache("or-zdr-endpoints", { endpoints: [endpoint()] });
    const warnings: string[] = [];
    const catalog = await oc.fetchZdrCatalog({
      fresh: true,
      log: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    // With no credential a fresh read has nothing to fall back on, so the
    // cached rows must not appear.
    expect(catalog.tags.size).toBe(0);
    expect(warnings).toHaveLength(1);
  });

  test("warns with the cache's age when the cached payload is unusable", async () => {
    oc.writeCache("or-zdr-endpoints", { endpoints: [] });
    const warnings: string[] = [];
    const catalog = await oc.fetchZdrCatalog({
      log: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    expect(catalog.tags.size).toBe(0);
    expect(catalog.zdr.size).toBe(0);
    expect(warnings).toEqual([
      "Warning: no OpenRouter credential for /endpoints/zdr — cached copy is 0 min old. ZDR data omitted.",
    ]);
  });

  test("says there is no cached copy when the file is absent", async () => {
    rmSync(join(oc.cacheDir(), "or-zdr-endpoints.json"), { force: true });
    const warnings: string[] = [];
    const catalog = await oc.fetchZdrCatalog({
      log: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    expect(catalog.tags.size).toBe(0);
    expect(warnings).toEqual([
      "Warning: no OpenRouter credential for /endpoints/zdr — no cached copy. ZDR data omitted.",
    ]);
  });
});

describe("fetchModelEndpoints", () => {
  test("rejects a slug that is not author/model without a request", async () => {
    return expect(oc.fetchModelEndpoints("acme", { log: silentLog })).rejects.toThrow(
      '-e expects "author/slug", got "acme"',
    );
  });

  test("fresh refetches instead of serving the cached endpoints", async () => {
    const slug = "acme/model";
    oc.writeCache(`or-endpoints-${slug.replace(/\//g, "__")}`, {
      slug,
      id: slug,
      name: "cached",
      eps: [endpoint({ provider_name: "Cached" })],
    });

    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ data: { id: slug, name: "live", endpoints: [endpoint({ provider_name: "Live" })] } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    try {
      const fetched = await oc.fetchModelEndpoints(slug, { log: silentLog, fresh: true });
      expect(calls).toBe(1);
      expect(fetched.name).toBe("live");

      // Without `fresh` the cached copy answers and the network stays untouched.
      const cached = await oc.fetchModelEndpoints(slug, { log: silentLog });
      expect(calls).toBe(1);
      expect(cached.name).toBe("live");
    } finally {
      globalThis.fetch = original;
    }
  });
});
