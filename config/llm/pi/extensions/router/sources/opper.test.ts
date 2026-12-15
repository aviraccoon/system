import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveTags, type ModelHandling } from "../../shared/model-tags";
import { writeCache } from "../../shared/or-catalog";
import { formatRoute, onwardFrom } from "../../shared/route-catalog";
import {
  cachedRoutes,
  cacheExpiry,
  canonicalModel,
  fetchOpperCatalogue,
  fetchOpperPools,
  isTokenPriced,
  type OpperItem,
  type OpperPool,
  opper,
  toHandling,
  toPiModel,
  toPiModels,
  toPoolPiModels,
  toPoolRoutes,
  toRoute,
  toRoutes,
  usableItems,
  usablePools,
} from "./opper";

async function expectRejects(promise: Promise<unknown>, message: string): Promise<void> {
  let rejected = false;
  try {
    await promise;
  } catch (error) {
    rejected = true;
    expect(error instanceof Error ? error.message : String(error)).toContain(message);
  }
  expect(rejected).toBe(true);
}

function item(overrides: Partial<OpperItem> = {}): OpperItem {
  return {
    id: "host/model-a",
    name: "Model A",
    type: "llm",
    model: "model-a",
    context_window: 1000,
    max_output_tokens: 200,
    quantization: "fp8",
    input_modalities: ["text", "image", "video"],
    params: { reasoning: { default: "high" } },
    provider: { slug: "host", display_name: "Host", owner_country: "SI" },
    pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6], cached_input: [0.005] },
    compliance: {
      inference_location: "EU",
      training: "no",
      logging: "none",
      moderation: "none",
      third_party_access: false,
      zdr: { subprocessors: false },
    },
    ...overrides,
  };
}

describe("isTokenPriced", () => {
  test("accepts a per-token chat route", () => {
    expect(isTokenPriced(item())).toBe(true);
  });

  test("rejects any other billing unit", () => {
    expect(isTokenPriced(item({ pricing: { billing_unit: "per_image", input: [0.2], output: [0.6] } }))).toBe(false);
  });

  test("rejects a route missing either axis", () => {
    expect(isTokenPriced(item({ pricing: { billing_unit: "per_mtok", input: [0.2] } }))).toBe(false);
  });
});

describe("canonicalModel", () => {
  test("uses the checkpoint key, not the route id", () => {
    expect(canonicalModel(item({ id: "host/model-a", model: "model-a" }))).toBe("model-a");
  });

  test("keeps two dated releases apart when the checkpoint key is absent", () => {
    const dated = canonicalModel(item({ id: "host/model-a-snapshot", model: undefined }));
    const undated = canonicalModel(item({ id: "host/model-a", model: undefined }));
    expect(dated).not.toBe(undated);
  });
});

describe("toPiModel", () => {
  test("id is the route id, so selecting the model fixes the host", () => {
    expect(toPiModel(item())?.id).toBe("host/model-a");
  });

  test("prices come from the array heads, cache read from cached_input", () => {
    expect(toPiModel(item())?.cost).toEqual({ input: 0.2, output: 0.6, cacheRead: 0.005, cacheWrite: 0 });
  });

  test("a route with no cached_input bills cached tokens at its input rate", () => {
    const model = toPiModel(item({ pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6] } }));
    expect(model?.cost.cacheRead).toBe(0.2);
  });

  test("input modalities pi cannot send are dropped", () => {
    expect(toPiModel(item())?.input).toEqual(["text", "image"]);
  });

  test("reasoning follows the params block", () => {
    expect(toPiModel(item())?.reasoning).toBe(true);
    expect(toPiModel(item({ params: {} }))?.reasoning).toBe(false);
  });

  test("max output falls back inside the context window", () => {
    expect(toPiModel(item({ max_output_tokens: undefined }))?.maxTokens).toBe(1000);
  });

  test("a route with no context window is skipped", () => {
    expect(toPiModel(item({ context_window: 0 }))).toBeUndefined();
  });
});

describe("toHandling", () => {
  /** One catalogue row with only the handling fields under test. */
  const row = (compliance: OpperItem["compliance"]): ModelHandling => toHandling(item({ compliance }));

  test("the recorded safe answer on every axis is clean", () => {
    expect(
      row({
        inference_location: "EU",
        training: "no",
        logging: "none",
        moderation: "none",
        third_party_access: false,
        zdr: { subprocessors: false },
      }),
    ).toEqual({
      inferenceLocation: "EU",
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "none",
    });
  });

  test("training is clean only on the recorded no", () => {
    expect(row({ training: "no" }).trainsOnPrompts).toBe(false);
    expect(row({ training: "yes" }).trainsOnPrompts).toBe(true);
    expect(row({}).trainsOnPrompts).toBe(true);
  });

  test("logging is clean only on none", () => {
    expect(row({ logging: "none" }).retainsPrompts).toBe(false);
    expect(row({ logging: "30d" }).retainsPrompts).toBe(true);
    expect(row({}).retainsPrompts).toBe(true);
  });

  test("each moderation value maps to its own state", () => {
    expect(row({ moderation: "none" }).moderation).toBe("off");
    expect(row({ moderation: "default_on" }).moderation).toBe("flagged");
    expect(row({ moderation: "mandatory" }).moderation).toBe("on");
    expect(row({ moderation: "unknown" }).moderation).toBe("unrecorded");
    expect(row({}).moderation).toBe("unrecorded");
  });

  test("each access value maps to its own state", () => {
    expect(row({ zdr: { subprocessors: false } }).subprocessors).toBe("none");
    expect(row({ zdr: { subprocessors: true } }).subprocessors).toBe("reads");
    expect(row({ zdr: { subprocessors: null } }).subprocessors).toBe("unrecorded");
    expect(row({}).subprocessors).toBe("unrecorded");
    expect(row({ third_party_access: false }).thirdParty).toBe("none");
    expect(row({ third_party_access: true }).thirdParty).toBe("reads");
    expect(row({ third_party_access: null }).thirdParty).toBe("unrecorded");
  });

  test("an EU-owned row with no recorded location still derives eu", () => {
    const route = item({ compliance: {}, provider: { display_name: "Host", owner_country: "SI" } });
    expect(deriveTags(toHandling(route))).toContain("eu");
  });

  test("a parsed record derives the tags a policy reads", () => {
    const clean = row({
      inference_location: "SI",
      training: "no",
      logging: "none",
      moderation: "none",
      third_party_access: false,
      zdr: { subprocessors: false },
    });
    expect(deriveTags(clean).sort()).toEqual(["eu", "zdr"]);
    const flagged = row({
      inference_location: "FR",
      training: "no",
      logging: "none",
      moderation: "default_on",
      third_party_access: false,
      zdr: { subprocessors: false },
    });
    expect(deriveTags(flagged).sort()).toEqual(["eu", "zdr-safety"]);
    // The base row's host is EU-owned, so it still earns `eu` by location; what it
    // cannot earn is either zdr tier, because nothing about its handling is recorded.
    expect(deriveTags(row({}))).toEqual(["eu"]);
  });
});

describe("subprocessor access", () => {
  const withZdr = (subprocessors: boolean | null | undefined) =>
    item({ compliance: { ...item().compliance, zdr: { subprocessors } } });

  test("a host whose subprocessors cannot read content is kept", () => {
    expect(onwardFrom(toRoute(withZdr(false))?.handling)).toBe("none");
  });

  test("a host whose subprocessors may read content is kept and marked", () => {
    expect(onwardFrom(toRoute(withZdr(true))?.handling)).toBe("reads");
  });

  test("an unrecorded stance keeps the route and marks it unknown", () => {
    expect(onwardFrom(toRoute(withZdr(null))?.handling)).toBe("unknown");
    expect(onwardFrom(toRoute(item({ compliance: {} }))?.handling)).toBe("unknown");
  });
});

describe("tiers and campaigns", () => {
  test("a non-standard tier and its discount are carried on the row", () => {
    const route = toRoute(
      item({
        service_tier: "flex",
        pricing: { billing_unit: "per_mtok", input: [0.15], output: [0.5], cached_input: [0.0027] },
        list_pricing: { input: [0.3], output: [1], cached_input: [0.0054] },
        price_campaigns: [{ discount_percent: 50, active: true, ends_at: "2026-12-12T23:00:00Z" }],
        next_price_change_at: "2026-12-12T23:00:00Z",
      }),
    );
    expect(route?.tier).toBe("flex");
    expect(route?.discountPercent).toBe(50);
    expect(route?.discountEndsAt).toBe("2026-12-12T23:00:00Z");
    expect(route?.listOutputPerM).toBe(1);
    expect(route?.outputPerM).toBe(0.5);
  });

  test("a recurring window is a note, not a price change", () => {
    const route = toRoute(
      item({
        recurring_price_windows: [{ start: "22:00", end: "06:00", timezone: "Europe/Berlin", discount_percent: 50 }],
      }),
    );
    expect(route?.priceNote).toBe("50% 22:00-06:00 Europe/Berlin");
    expect(route?.discountPercent).toBeUndefined();
  });

  test("cache expires at the first published price change inside the hour", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const soon = new Date(now + 10 * 60 * 1000).toISOString();
    const later = new Date(now + 2 * 60 * 60 * 1000).toISOString();
    expect(cacheExpiry([item({ next_price_change_at: later }), item({ next_price_change_at: soon })], now)).toBe(
      now + 10 * 60 * 1000,
    );
    expect(cacheExpiry([item({ next_price_change_at: later })], now)).toBe(now + 60 * 60 * 1000);
    expect(cacheExpiry([], now)).toBe(now + 60 * 60 * 1000);
  });
});

describe("route stats, timing and context", () => {
  test("carries the one-day window, TTFT and context window onto the route", () => {
    const route = toRoute(item({ context_window: 1_048_576, performance: { tokens_per_second: 45, ttft_ms: 610 } }));
    expect(route?.tokensPerSecond).toBe(45);
    expect(route?.speedWindow).toBe("1d");
    expect(route?.ttftMs).toBe(610);
    expect(route?.contextLength).toBe(1_048_576);
  });

  test("missing performance leaves the timing fields unset", () => {
    const route = toRoute(item({ performance: undefined }));
    expect(route?.tokensPerSecond).toBeUndefined();
    expect(route?.ttftMs).toBeUndefined();
    expect(route?.speedWindow).toBe("1d");
    expect(route?.contextLength).toBe(1000);
  });
});

describe("Pool routes", () => {
  function pool(overrides: Partial<OpperPool> = {}): OpperPool {
    return {
      id: "model-alpha",
      context_length: 131_072,
      pricing: { prompt: "0.000001", completion: "0.000004", input_cache_read: "0.0000001" },
      architecture: { input_modalities: ["text", "image", "video"] },
      opper: {
        display_name: "Model Alpha",
        kind: "pool",
        type: "llm",
        members: ["host/model-alpha", "other/model-alpha"],
        capabilities: ["text", "tools", "reasoning"],
        max_output_tokens: 16_384,
        reasoning: { supported: ["high"] },
        zdr: { logging: false, moderation: false, training: false, subprocessors: false, caching: true },
        region: "EU",
      },
      ...overrides,
    };
  }

  test("maps a bare pool id to a pin-less route with worst-case price and aggregate handling", () => {
    const [route] = toPoolRoutes([pool()]);
    expect(route).toMatchObject({
      id: "model-alpha",
      model: "model-alpha",
      source: "opper",
      provider: "pool (2)",
      country: "EU",
      contextLength: 131_072,
      speedWindow: "1d",
    });
    expect(route.inputPerM).toBeCloseTo(1, 6);
    expect(route.outputPerM).toBeCloseTo(4, 6);
    expect(route.cacheReadPerM).toBeCloseTo(0.1, 6);
    expect(route.quant).toBeUndefined();
    expect(route.tier).toBeUndefined();
    expect(route.pin).toBeUndefined();
    expect(route.handling).toEqual({
      inferenceLocation: "EU",
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "unrecorded",
    });
    expect(onwardFrom(route.handling)).toBe("unknown");
  });

  test("pool handling fails closed when the all-members summary omits an answer", () => {
    const [route] = toPoolRoutes([
      pool({
        opper: {
          ...pool().opper,
          zdr: { logging: null, moderation: null, training: null, subprocessors: null },
          region: undefined,
          gdpr_residency: "EU",
        },
      }),
    ]);
    expect(route.handling).toEqual({
      inferenceLocation: "EU",
      trainsOnPrompts: true,
      retainsPrompts: true,
      moderation: "unrecorded",
      subprocessors: "unrecorded",
      thirdParty: "unrecorded",
    });
  });

  test("pool handling maps a reading subprocessor and routine moderation", () => {
    const [route] = toPoolRoutes([
      pool({
        opper: {
          ...pool().opper,
          zdr: { logging: true, moderation: true, training: true, subprocessors: true },
        },
      }),
    ]);
    expect(route.handling).toMatchObject({
      trainsOnPrompts: true,
      retainsPrompts: true,
      moderation: "on",
      subprocessors: "reads",
    });
  });

  test("skips non-pool, non-llm, empty and unpriced pool rows", () => {
    const routes = toPoolRoutes([
      pool({ opper: { ...pool().opper, kind: "model" } }),
      pool({ opper: { ...pool().opper, type: "embedding" } }),
      pool({ opper: { ...pool().opper, members: [] } }),
      pool({ opper: { ...pool().opper, members: undefined } }),
      pool({ pricing: { prompt: "", completion: "0.000001" } }),
      pool({ pricing: { prompt: "0.000001", completion: "dynamic" } }),
    ]);
    expect(routes).toEqual([]);
  });

  test("a pool model definition carries price, context, capabilities and handling", () => {
    const [model] = toPoolPiModels([pool()]);
    expect(model).toMatchObject({
      id: "model-alpha",
      name: "Model Alpha (pool)",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 131_072,
      maxTokens: 16_384,
    });
    expect(model?.cost.input).toBeCloseTo(1, 6);
    expect(model?.cost.output).toBeCloseTo(4, 6);
    expect(model?.cost.cacheRead).toBeCloseTo(0.1, 6);
    expect(model?.cost.cacheWrite).toBe(0);
    expect(model?.handling?.thirdParty).toBe("unrecorded");
  });

  test("pool model defaults cover missing display name, modalities, max output and reasoning", () => {
    const [model] = toPoolPiModels([
      pool({
        architecture: undefined,
        context_length: 1000,
        opper: {
          ...pool().opper,
          display_name: undefined,
          capabilities: [],
          reasoning: undefined,
          max_output_tokens: undefined,
        },
      }),
    ]);
    expect(model?.name).toBe("model-alpha (pool)");
    expect(model?.reasoning).toBe(false);
    expect(model?.input).toEqual(["text"]);
    expect(model?.maxTokens).toBe(1000);
  });

  test("a pool with no context window has no pi model, while its route still lists", () => {
    expect(toPoolPiModels([pool({ context_length: 0 })])).toEqual([]);
    expect(toPoolRoutes([pool({ context_length: 0 })])).toHaveLength(1);
  });

  test("a pool with capabilities thinking counts as reasoning without a reasoning block", () => {
    const [model] = toPoolPiModels([
      pool({ opper: { ...pool().opper, reasoning: undefined, capabilities: ["thinking"] } }),
    ]);
    expect(model?.reasoning).toBe(true);
  });

  test("usablePools keeps only rows with an id", () => {
    expect(usablePools([null, { name: "no id" }, pool()])).toHaveLength(1);
    expect(usablePools(undefined)).toEqual([]);
  });

  test("pool cache serves on the next read and refetches when fresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-pools-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls++;
      expect(String(input)).toBe("https://api.opper.ai/v3/compat/models?type=pool");
      return new Response(JSON.stringify({ data: [pool()] }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      expect(await fetchOpperPools()).toHaveLength(1);
      expect(await fetchOpperPools()).toHaveLength(1);
      expect(calls).toBe(1);
      expect(await fetchOpperPools({ fresh: true })).toHaveLength(1);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.OR_CATALOG_CACHE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pool fetch failures reject and an empty payload warns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-pools-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch;
      await expectRejects(fetchOpperPools(), "pools request failed: offline");

      globalThis.fetch = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
      await expectRejects(fetchOpperPools(), "pools request failed: 503");

      const warnings: string[] = [];
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch;
      expect(await fetchOpperPools({ fresh: true, log: { info: () => {}, warn: (m) => warnings.push(m) } })).toEqual(
        [],
      );
      expect(warnings.some((warning) => warning.includes("no routes"))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.OR_CATALOG_CACHE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cached routes include cached pools and drop expired ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-pools-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    const realCacheDir = process.env.OR_CATALOG_CACHE_DIR;
    try {
      writeCache("opper-models", { models: [item()], expiresAt: Date.now() + 60_000 });
      writeCache("opper-pools", { pools: [pool()], expiresAt: Date.now() + 60_000 });
      expect(
        cachedRoutes()
          ?.map((route) => route.id)
          .sort(),
      ).toEqual(["host/model-a", "model-alpha"]);

      writeCache("opper-pools", { pools: [pool()], expiresAt: Date.now() - 1_000 });
      expect(cachedRoutes()?.map((route) => route.id)).toEqual(["host/model-a"]);
    } finally {
      if (realCacheDir === undefined) delete process.env.OR_CATALOG_CACHE_DIR;
      else process.env.OR_CATALOG_CACHE_DIR = realCacheDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the source returns concrete and pin-less pool routes and models from both catalogues", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-source-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v3/compat/models?type=pool")) {
        return new Response(JSON.stringify({ data: [pool()] }), { status: 200 });
      }
      if (url.includes("/v3/models")) {
        return new Response(JSON.stringify({ models: [item()], has_more: false }), { status: 200 });
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;
    try {
      const routes = await opper.routes({ fresh: true });
      expect(routes.map((route) => route.id).sort()).toEqual(["host/model-a", "model-alpha"]);
      const models = await opper.provider?.models();
      expect(models?.map((model) => model.id).sort()).toEqual(["host/model-a", "model-alpha"]);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.OR_CATALOG_CACHE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing pool fetch warns and leaves the concrete routes intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-source-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v3/compat/models?type=pool")) return new Response("no", { status: 503 });
      if (url.includes("/v3/models")) {
        return new Response(JSON.stringify({ models: [item()], has_more: false }), { status: 200 });
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;
    const warnings: string[] = [];
    try {
      const routes = await opper.routes({
        fresh: true,
        log: { info: () => {}, warn: (message) => warnings.push(message) },
      });
      expect(routes.map((route) => route.id)).toEqual(["host/model-a"]);
      expect(warnings.some((warning) => warning.includes("pools unavailable"))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.OR_CATALOG_CACHE_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("provider ownership", () => {
  test("an EU-owned host is kept", () => {
    expect(toPiModel(item({ provider: { display_name: "Host", owner_country: "SI" } }))).toBeDefined();
  });

  test("a non-EU host is dropped even when inference runs in the EU", () => {
    expect(toPiModel(item({ provider: { display_name: "Host", owner_country: "US" } }))).toBeUndefined();
  });

  test("an unrecorded owner country is dropped rather than assumed", () => {
    expect(toPiModel(item({ provider: { display_name: "Host" } }))).toBeUndefined();
  });
});

describe("toPiModels", () => {
  test("de-duplicates a row repeated across a page boundary", () => {
    expect(toPiModels([item(), item()])).toHaveLength(1);
  });
});

describe("toRoutes", () => {
  const rows = [
    item({
      id: "host/fam-snapshot",
      model: "fam-snapshot",
      pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6] },
    }),
    item({ id: "host/fam", model: "fam", pricing: { billing_unit: "per_mtok", input: [0.3], output: [0.9] } }),
  ];

  test("lists every route, cheapest input first", () => {
    expect(toRoutes(rows).map((route) => route.id)).toEqual(["host/fam-snapshot", "host/fam"]);
  });
});

describe("route rows", () => {
  test("an absent cache rate sits in the priced row's slot", () => {
    const withoutCache = toRoutes([item({ pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6] } })])[0];
    const withCache = toRoutes([
      item({ pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6], cached_input: [0.005] } }),
    ])[0];
    const priced = formatRoute(withCache);
    const absent = formatRoute(withoutCache);
    const slotEnd = priced.indexOf("$0.005") + "$0.005".length - 1;
    expect(absent.indexOf("-", absent.indexOf("$0.600/"))).toBe(slotEnd);
  });

  test("usableItems tolerates a malformed page", () => {
    expect(usableItems([null, { name: "no id" }, item()])).toHaveLength(1);
    expect(usableItems(undefined)).toEqual([]);
  });
});

describe("fetchOpperCatalogue", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.OR_CATALOG_CACHE_DIR;
  });

  function cacheDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "opper-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    return dir;
  }

  test("serves the cache on the next read and refetches when fresh", async () => {
    const dir = cacheDir();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ models: [item()], has_more: false }), { status: 200 });
    }) as unknown as typeof fetch;

    expect(await fetchOpperCatalogue()).toHaveLength(1);
    expect(await fetchOpperCatalogue()).toHaveLength(1);
    expect(calls).toBe(1);

    expect(await fetchOpperCatalogue({ fresh: true })).toHaveLength(1);
    expect(calls).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a page that does not advance stops the fetch", async () => {
    const dir = cacheDir();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ models: [item()], has_more: true, next_offset: 0 }), {
        status: 200,
      })) as unknown as typeof fetch;

    await expectRejects(fetchOpperCatalogue(), "did not advance");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a catalogue with no usable rows returns empty", async () => {
    const dir = cacheDir();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ models: [{ name: "no id" }], has_more: false }), {
        status: 200,
      })) as unknown as typeof fetch;
    expect(await fetchOpperCatalogue()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("cachedRoutes", () => {
  const realCacheDir = process.env.OR_CATALOG_CACHE_DIR;

  afterEach(() => {
    if (realCacheDir === undefined) delete process.env.OR_CATALOG_CACHE_DIR;
    else process.env.OR_CATALOG_CACHE_DIR = realCacheDir;
  });

  test("nothing cached reads as undefined", () => {
    process.env.OR_CATALOG_CACHE_DIR = mkdtempSync(join(tmpdir(), "opper-cache-"));
    expect(cachedRoutes()).toBeUndefined();
  });

  test("a valid entry is served", () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    writeCache("opper-models", { models: [item()], expiresAt: Date.now() + 60_000 });
    expect(cachedRoutes()?.map((route) => route.id)).toEqual(["host/model-a"]);
  });

  test("a malformed cache payload reads as nothing cached", () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    writeCache("opper-models", {});
    expect(cachedRoutes()).toBeUndefined();
  });

  test("a stored expiry in the past is not served", () => {
    const dir = mkdtempSync(join(tmpdir(), "opper-cache-"));
    process.env.OR_CATALOG_CACHE_DIR = dir;
    writeCache("opper-models", { models: [item()], expiresAt: Date.now() - 1_000 });
    expect(cachedRoutes()).toBeUndefined();
  });
});

describe("guards that keep an absent field from rejecting a row", () => {
  test("a row with no type is still callable", () => {
    expect(toRoute(item({ type: undefined }))).toBeDefined();
  });

  test("a row with no billing unit is still priced", () => {
    const route = toRoute(item({ pricing: { input: [0.2], output: [0.6] } }));
    expect(route?.inputPerM).toBe(0.2);
  });

  test("a price change already in the past does not shorten the cache", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const past = new Date(now - 60_000).toISOString();
    expect(cacheExpiry([item({ next_price_change_at: past })], now)).toBe(now + 3_600_000);
  });
});
