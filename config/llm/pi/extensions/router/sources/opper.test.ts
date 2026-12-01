import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCache } from "../../shared/or-catalog";
import { formatRoute } from "../../shared/route-catalog";
import {
  cachedRoutes,
  cacheExpiry,
  canonicalModel,
  fetchOpperCatalogue,
  isTokenPriced,
  type OpperItem,
  toPiModel,
  toPiModels,
  toRoute,
  toRoutes,
  usableItems,
} from "./opper";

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
    compliance: { zdr: { subprocessors: false } },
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
    const dated = canonicalModel(item({ id: "host/model-a-1017", model: undefined }));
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

describe("subprocessor access", () => {
  const withZdr = (subprocessors: boolean | null | undefined) => item({ compliance: { zdr: { subprocessors } } });

  test("a host whose subprocessors cannot read content is kept", () => {
    expect(toRoute(withZdr(false))?.subprocessors).toBe("none");
  });

  test("a host whose subprocessors may read content is dropped", () => {
    expect(toRoute(withZdr(true))).toBeUndefined();
  });

  test("an unrecorded stance keeps the route and marks it unknown", () => {
    expect(toRoute(withZdr(null))?.subprocessors).toBe("unknown");
    expect(toRoute(item({ compliance: {} }))?.subprocessors).toBe("unknown");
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
      id: "host/fam-1017",
      model: "fam-1017",
      pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6] },
    }),
    item({ id: "host/fam", model: "fam", pricing: { billing_unit: "per_mtok", input: [0.3], output: [0.9] } }),
  ];

  test("lists every route, cheapest input first", () => {
    expect(toRoutes(rows).map((route) => route.id)).toEqual(["host/fam-1017", "host/fam"]);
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

    await expect(fetchOpperCatalogue()).rejects.toThrow("did not advance");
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
