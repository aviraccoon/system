import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildZdrCatalog, type OREndpoint, type ORProvider, writeCache } from "../../shared/or-catalog";
import { buildRoutes, openrouter } from "./openrouter";

function endpoint(over: Partial<OREndpoint> = {}): OREndpoint {
  return {
    name: "Acme | acme/model-a",
    model_id: "acme/model-a",
    provider_name: "Acme",
    tag: "acme/fp8/priority",
    service_tier: "priority",
    quantization: "fp8",
    status: 0,
    context_length: 1_048_576,
    pricing: {
      prompt: "0.000000098",
      completion: "0.000000294",
      input_cache_read: "0.00000000294",
    },
    throughput_last_30m: { p50: 113, p75: 100, p90: 80, p99: 40 },
    latency_last_30m: { p50: 607, p75: 800, p90: 1200, p99: 2000 },
    uptime_last_5m: 100,
    uptime_last_30m: 100,
    uptime_last_1d: 99,
    ...over,
  };
}

const providers: ORProvider[] = [
  { name: "Acme", slug: "acme", headquarters: "DE", datacenters: null },
  { name: "Beta", slug: "beta", headquarters: "NL", datacenters: ["NL"] },
];

describe("buildRoutes", () => {
  test("maps a ZDR endpoint row into a route with stats, context, price and policy", () => {
    const [route] = buildRoutes({ zdr: [endpoint()], providers, zdrKnown: true });
    expect(route).toMatchObject({
      id: "acme/model-a",
      model: "model-a",
      source: "openrouter",
      provider: "Acme",
      country: "DE",
      quant: "fp8",
      tier: "priority",
      tokensPerSecond: 113,
      speedWindow: "30m",
      ttftMs: 607,
      contextLength: 1_048_576,
      pin: "acme/fp8/priority",
      zdrEligible: true,
      safetyRetention: false,
      up: true,
    });
    expect(route.inputPerM).toBeCloseTo(0.098, 6);
    expect(route.outputPerM).toBeCloseTo(0.294, 6);
    expect(route.cacheReadPerM).toBeCloseTo(0.00294, 6);
  });

  test("keeps missing metrics, unknown quantization and a down status honest", () => {
    const [route] = buildRoutes({
      zdr: [
        endpoint({
          quantization: "unknown",
          service_tier: null,
          status: -5,
          throughput_last_30m: null,
          latency_last_30m: null,
          safety_retention: true,
        }),
      ],
      providers,
      zdrKnown: true,
    });
    expect(route.quant).toBeUndefined();
    expect(route.tier).toBeUndefined();
    expect(route.tokensPerSecond).toBeUndefined();
    expect(route.ttftMs).toBeUndefined();
    expect(route.up).toBe(false);
    expect(route.safetyRetention).toBe(true);
  });

  test("drops rows without a model id, tag, or usable prompt and completion prices", () => {
    const routes = buildRoutes({
      zdr: [
        endpoint({ model_id: undefined }),
        endpoint({ tag: "" }),
        endpoint({ pricing: { prompt: "", completion: "0.000001" } }),
        endpoint({ pricing: { prompt: "0.000001", completion: "dynamic" } }),
        endpoint({ pricing: { prompt: "0.000001", completion: "-1" } }),
      ],
      providers,
      zdrKnown: true,
    });
    expect(routes).toEqual([]);
  });

  test("an unknown provider slug or a missing headquarters leaves country unset", () => {
    const missing = buildRoutes({ zdr: [endpoint({ tag: "mystery/fp8" })], providers, zdrKnown: true });
    expect(missing[0].country).toBeUndefined();
    const nullHq = buildRoutes({
      zdr: [endpoint()],
      providers: [{ name: "Acme", slug: "acme", headquarters: null }],
      zdrKnown: true,
    });
    expect(nullHq[0].country).toBeUndefined();
  });

  test("a provider with no cache-read rate has no cache tier", () => {
    const [route] = buildRoutes({
      zdr: [endpoint({ pricing: { prompt: "0.000001", completion: "0.000002" } })],
      providers,
      zdrKnown: true,
    });
    expect(route.cacheReadPerM).toBeUndefined();
  });

  test("current-model endpoints add non-ZDR rows and do not overwrite the ZDR row's flags", () => {
    const shared = endpoint({ safety_retention: true });
    const noZdr = endpoint({
      provider_name: "Beta",
      tag: "beta/fp8",
      model_id: undefined,
      service_tier: null,
      quantization: null,
    });
    const routes = buildRoutes({
      zdr: [shared],
      current: [shared, noZdr],
      currentModelId: "acme/model-a",
      providers,
      zdrKnown: true,
    });
    expect(routes).toHaveLength(2);
    const zdrRow = routes.find((route) => route.pin === "acme/fp8/priority");
    expect(zdrRow?.zdrEligible).toBe(true);
    expect(zdrRow?.safetyRetention).toBe(true);
    const noZdrRow = routes.find((route) => route.pin === "beta/fp8");
    expect(noZdrRow?.model).toBe("model-a");
    expect(noZdrRow?.zdrEligible).toBe(false);
    expect(noZdrRow?.safetyRetention).toBeUndefined();
    expect(noZdrRow?.quant).toBeUndefined();
  });

  test("a current endpoint matching a tag-only ZDR row inherits eligible and safety-retention flags", () => {
    const tagOnly = endpoint({ model_id: undefined, tag: "acme/fp8", safety_retention: true });
    const catalog = buildZdrCatalog([tagOnly]);
    const [route] = buildRoutes({
      zdr: catalog.endpoints,
      zdrCatalog: catalog,
      current: [endpoint({ model_id: undefined, tag: "acme/fp8", safety_retention: undefined })],
      currentModelId: "acme/model-a",
      providers,
      zdrKnown: true,
    });
    expect(route.zdrEligible).toBe(true);
    expect(route.safetyRetention).toBe(true);
    expect(route.pin).toBe("acme/fp8");
  });

  test("without a loaded ZDR catalogue current-only rows stay unknown rather than non-ZDR", () => {
    const [route] = buildRoutes({
      zdr: [],
      current: [endpoint()],
      currentModelId: "acme/model-a",
      providers,
      zdrKnown: false,
    });
    expect(route.zdrEligible).toBeUndefined();
    expect(route.safetyRetention).toBeUndefined();
  });

  test("a current endpoint with no model id falls back to the current model id", () => {
    const [route] = buildRoutes({
      zdr: [],
      current: [endpoint({ model_id: undefined, tag: "acme/fp8" })],
      currentModelId: "acme/model-a",
      providers,
      zdrKnown: true,
    });
    expect(route.id).toBe("acme/model-a");
    expect(route.pin).toBe("acme/fp8");
  });

  test("orders rows deterministically by model, pin and provider", () => {
    const routes = buildRoutes({
      zdr: [
        endpoint({ tag: "beta/fp8", provider_name: "Beta" }),
        endpoint({ tag: "acme/fp8", provider_name: "Acme" }),
        endpoint({ model_id: "alpha/model-a", tag: "acme/fp8" }),
      ],
      providers,
      zdrKnown: true,
    });
    expect(routes.map((route) => `${route.id}|${route.pin}`)).toEqual([
      "acme/model-a|acme/fp8",
      "acme/model-a|beta/fp8",
      "alpha/model-a|acme/fp8",
    ]);
  });
});

describe("the source", () => {
  const realFetch = globalThis.fetch;
  let cacheDir = "";

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
    cacheDir = "";
    delete process.env.OR_CATALOG_CACHE_DIR;
  });

  function setupCache(): void {
    cacheDir = mkdtempSync(join(tmpdir(), "router-source-"));
    process.env.OR_CATALOG_CACHE_DIR = cacheDir;
  }

  function stubFetch(handler: (path: string, auth: string | undefined) => Response): {
    calls: Array<{ path: string; auth: string | undefined; signal: AbortSignal | undefined }>;
  } {
    const calls: Array<{ path: string; auth: string | undefined; signal: AbortSignal | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const auth = headers.Authorization ?? headers.authorization;
      calls.push({ path: url.pathname, auth, signal: init?.signal ?? undefined });
      return handler(url.pathname, auth);
    }) as unknown as typeof fetch;
    return { calls };
  }

  const zdrPath = "/api/v1/endpoints/zdr";
  const providersPath = "/api/v1/providers";
  const modelPath = "/api/v1/models/acme/model-a/endpoints";
  const gatewayModel = {
    id: "acme/model-a",
    provider: "acme-gateway",
    baseUrl: "https://gateway.acme.example/openrouter.ai/v1",
  };

  test("fetches the global catalogue, providers and the current model's endpoints with the key", async () => {
    setupCache();
    const { calls } = stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      if (path === modelPath) {
        return new Response(
          JSON.stringify({
            data: {
              id: "acme/model-a",
              name: "Model A",
              endpoints: [
                endpoint(),
                endpoint({
                  provider_name: "Beta",
                  tag: "beta/fp8",
                  pricing: { prompt: "0.0000002", completion: "0.0000008" },
                }),
              ],
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected path ${path}`);
    });
    const asked: string[] = [];
    const routes = await openrouter.routes({
      current: gatewayModel,
      apiKey: async (provider) => {
        asked.push(provider);
        return "key-1";
      },
    });
    expect(asked).toEqual(["acme-gateway"]);
    expect(calls.map((call) => call.path).sort()).toEqual([zdrPath, providersPath, modelPath].sort());
    expect(calls.filter((call) => call.path !== providersPath).every((call) => call.auth === "Bearer key-1")).toBe(
      true,
    );
    expect(calls.find((call) => call.path === providersPath)?.auth).toBeUndefined();
    expect(routes.map((route) => route.pin)).toEqual(["acme/fp8/priority", "beta/fp8"]);
    expect(routes.find((route) => route.pin === "beta/fp8")?.zdrEligible).toBe(false);
  });

  test("falls back to the source key when the current provider has none", async () => {
    setupCache();
    stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      if (path === modelPath)
        return new Response(JSON.stringify({ data: { endpoints: [endpoint()] } }), { status: 200 });
      throw new Error(`unexpected path ${path}`);
    });
    const asked: string[] = [];
    const routes = await openrouter.routes({
      current: { id: "acme/model-a", provider: "acme-sidecar", baseUrl: gatewayModel.baseUrl },
      apiKey: async (provider) => {
        asked.push(provider);
        return asked.length === 2 ? "main-key" : undefined;
      },
    });
    expect(asked).toHaveLength(2);
    expect(routes).toHaveLength(1);
  });

  test("a model with no gateway provider only gets the global rows and no per-model call", async () => {
    setupCache();
    const { calls } = stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      throw new Error(`unexpected path ${path}`);
    });
    const routes = await openrouter.routes({
      current: { id: "host/model-a", provider: "other" },
      apiKey: async () => "key-1",
    });
    expect(calls.map((call) => call.path)).not.toContain(modelPath);
    expect(routes).toHaveLength(1);
  });

  test("an alias current model does not attempt a per-model endpoints call", async () => {
    setupCache();
    const { calls } = stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      throw new Error(`unexpected path ${path}`);
    });
    await openrouter.routes({
      current: { id: "~acme/model-a", provider: "acme-gateway", baseUrl: gatewayModel.baseUrl },
      apiKey: async () => "key-1",
    });
    expect(calls.map((call) => call.path)).not.toContain(modelPath);
  });

  test("without a key the current model's public endpoints still list, with unknown ZDR and no stats", async () => {
    setupCache();
    const { calls } = stubFetch((path) => {
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      if (path === modelPath) {
        return new Response(
          JSON.stringify({
            data: { endpoints: [endpoint({ throughput_last_30m: null, latency_last_30m: null })] },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected path ${path}`);
    });
    const routes = await openrouter.routes({ current: gatewayModel });
    expect(calls.map((call) => call.path).sort()).toEqual([providersPath, modelPath].sort());
    expect(routes).toHaveLength(1);
    expect(routes[0].zdrEligible).toBeUndefined();
    expect(routes[0].tokensPerSecond).toBeUndefined();
  });

  test("a failing per-model fetch warns and keeps the global rows", async () => {
    setupCache();
    stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      if (path === modelPath) return new Response("boom", { status: 500, statusText: "Server Error" });
      throw new Error(`unexpected path ${path}`);
    });
    const warnings: string[] = [];
    const routes = await openrouter.routes({
      current: gatewayModel,
      apiKey: async () => "key-1",
      log: { info: () => {}, warn: (message) => warnings.push(message) },
    });
    expect(routes.map((route) => route.pin)).toEqual(["acme/fp8/priority"]);
    expect(warnings.some((warning) => warning.includes("could not fetch endpoints"))).toBe(true);
  });

  test("passes the abort signal to every endpoint fetch", async () => {
    setupCache();
    const controller = new AbortController();
    const { calls } = stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      return new Response(JSON.stringify({ data: { endpoints: [endpoint()] } }), { status: 200 });
    });
    await openrouter.routes({ current: gatewayModel, apiKey: async () => "key-1", signal: controller.signal });
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.signal === controller.signal)).toBe(true);
  });

  test("cached routes serve ZDR rows and provider countries without fetching", () => {
    setupCache();
    writeCache("or-zdr-endpoints", { endpoints: [endpoint()] });
    writeCache("or-providers", { providers });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("network should not be reached");
    }) as unknown as typeof fetch;
    const routes = openrouter.cached?.();
    expect(routes).toHaveLength(1);
    expect(routes?.[0].country).toBe("DE");
    expect(routes?.[0].zdrEligible).toBe(true);
    expect(calls).toBe(0);
  });

  test("cached routes include cached current-model endpoints and their non-ZDR rows", () => {
    setupCache();
    writeCache("or-zdr-endpoints", { endpoints: [endpoint()] });
    writeCache("or-providers", { providers });
    writeCache("or-endpoints-acme__model-a", {
      slug: "acme/model-a",
      id: "acme/model-a",
      name: "Model A",
      eps: [
        endpoint(),
        endpoint({
          provider_name: "Beta",
          tag: "beta/fp8",
          model_id: undefined,
          pricing: { prompt: "0.0000002", completion: "0.0000008" },
        }),
      ],
    });
    const routes = openrouter.cached?.(gatewayModel);
    expect(routes?.map((route) => route.pin).sort()).toEqual(["acme/fp8/priority", "beta/fp8"]);
    expect(routes?.find((route) => route.pin === "beta/fp8")?.zdrEligible).toBe(false);
  });

  test("cached routes are undefined when nothing usable is cached", () => {
    setupCache();
    expect(openrouter.cached?.()).toBeUndefined();
  });

  test("with no current model the global catalogue and providers are enough", async () => {
    setupCache();
    const { calls } = stubFetch((path) => {
      if (path === zdrPath) return new Response(JSON.stringify({ data: [endpoint()] }), { status: 200 });
      if (path === providersPath) return new Response(JSON.stringify({ data: providers }), { status: 200 });
      throw new Error(`unexpected path ${path}`);
    });
    const routes = await openrouter.routes({ apiKey: async () => "key-1" });
    expect(calls.map((call) => call.path).sort()).toEqual([zdrPath, providersPath].sort());
    expect(routes).toHaveLength(1);
  });
});
