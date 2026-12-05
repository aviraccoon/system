import { describe, expect, test } from "bun:test";
import type { ModelHandling } from "./model-tags";
import { formatRoute, onwardFrom, type Route, rankRoutes, sortRoutes } from "./route-catalog";

function route(overrides: Partial<Route> = {}): Route {
  return {
    id: "host/model-a",
    model: "model-a",
    source: "example",
    provider: "Host",
    country: "DE",
    quant: "fp8",
    inputPerM: 0.2,
    outputPerM: 0.6,
    cacheReadPerM: 0.005,
    ...overrides,
  };
}

describe("sortRoutes", () => {
  test("cheapest input first", () => {
    const rows = sortRoutes([route({ id: "b", inputPerM: 0.3 }), route({ id: "a", inputPerM: 0.1 })]);
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
  });

  test("at equal price, a recorded no-subprocessor route wins over an unrecorded one", () => {
    const clean: ModelHandling = {
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "none",
    };
    const rows = sortRoutes([
      route({ id: "unknown", handling: { ...clean, subprocessors: "unrecorded" } }),
      route({ id: "none", handling: clean }),
    ]);
    expect(rows.map((row) => row.id)).toEqual(["none", "unknown"]);
  });

  test("ties past that break on id, so the order is stable", () => {
    const rows = sortRoutes([route({ id: "b" }), route({ id: "a" })]);
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
  });
});

describe("rankRoutes", () => {
  test("a route that is best on both axes scores 1", () => {
    const [best] = rankRoutes([route({ id: "best", outputPerM: 0.5, tokensPerSecond: 100 })]);
    expect(best.score).toBeCloseTo(1, 5);
  });

  test("a several-times dearer route cannot be rescued by being faster", () => {
    const rows = rankRoutes([
      route({ id: "fast-dear", outputPerM: 10, tokensPerSecond: 400 }),
      route({ id: "mid", outputPerM: 1.0, tokensPerSecond: 120 }),
    ]);
    expect(rows.map((row) => row.route.id)).toEqual(["mid", "fast-dear"]);
  });

  test("a mildly dearer route does win when it is several times faster", () => {
    const rows = rankRoutes([
      route({ id: "cheap-slow", outputPerM: 1.0, tokensPerSecond: 30 }),
      route({ id: "dear-fast", outputPerM: 1.5, tokensPerSecond: 300 }),
    ]);
    expect(rows[0].route.id).toBe("dear-fast");
  });

  test("an unmeasured route never wins on price", () => {
    const rows = rankRoutes([
      route({ id: "unmeasured", outputPerM: 0.1 }),
      route({ id: "measured", outputPerM: 0.2, tokensPerSecond: 100 }),
    ]);
    expect(rows[0].route.id).toBe("measured");
  });

  test("a cheaper route that is no slower ranks higher", () => {
    const rows = rankRoutes([
      route({ id: "dear-slow", outputPerM: 2, tokensPerSecond: 100 }),
      route({ id: "cheap-fast", outputPerM: 0.5, tokensPerSecond: 200 }),
    ]);
    expect(rows.map((row) => row.route.id)).toEqual(["cheap-fast", "dear-slow"]);
  });

  test("at equal throughput the cheaper route ranks higher", () => {
    const rows = rankRoutes([
      route({ id: "dear", outputPerM: 2, tokensPerSecond: 100 }),
      route({ id: "cheap", outputPerM: 0.5, tokensPerSecond: 100 }),
    ]);
    expect(rows.map((row) => row.route.id)).toEqual(["cheap", "dear"]);
  });

  test("harmonic loses a one-axis wonder that an arithmetic mean would pick", () => {
    // Ratios (price, speed): (1, 0.01) is cheap and glacial; (0.1, 1) is dear and
    // fast. Arithmetic: 0.55*1+0.45*0.01 = 0.5545 beats 0.55*0.1+0.45 = 0.505;
    // harmonic puts the fast route first (0.1680 against 0.0220).
    const rows = rankRoutes([
      route({ id: "cheap-glacial", outputPerM: 0.5, tokensPerSecond: 4 }),
      route({ id: "dear-middling", outputPerM: 5.0, tokensPerSecond: 400 }),
    ]);
    expect(rows[0].route.id).toBe("dear-middling");
  });

  test("a free route does not flatten the paid ones", () => {
    // Free and the cheapest paid route both saturate the ratio at 1, so the tie
    // breaks on id; the dear route keeps its price ratio instead of collapsing.
    const rows = rankRoutes([
      route({ id: "zzz-free", outputPerM: 0, tokensPerSecond: 100 }),
      route({ id: "aaa-paid", outputPerM: 1, tokensPerSecond: 100 }),
      route({ id: "mmm-dear", outputPerM: 5, tokensPerSecond: 100 }),
    ]);
    expect(rows.map((row) => row.route.id)).toEqual(["aaa-paid", "zzz-free", "mmm-dear"]);
    expect(rows[1].priceRatio).toBe(1);
    expect(rows[2].priceRatio).toBeCloseTo(0.2, 5);
  });

  test("with no measured route anywhere, the price axis decides", () => {
    const rows = rankRoutes([
      route({ id: "dear", outputPerM: 2, tokensPerSecond: undefined }),
      route({ id: "cheap", outputPerM: 0.5, tokensPerSecond: undefined }),
    ]);
    expect(rows.map((row) => row.route.id)).toEqual(["cheap", "dear"]);
    expect(rows[0].score).toBeCloseTo(1, 5);
  });

  test("ratios are relative to the set, not to absolute thresholds", () => {
    const [priceRatio] = rankRoutes([
      route({ id: "cheap", outputPerM: 0.5, tokensPerSecond: 100 }),
      route({ id: "dear", outputPerM: 1.5, tokensPerSecond: 100 }),
    ]);
    expect(priceRatio.priceRatio).toBeCloseTo(1, 5);
  });

  test("the mix flips a route that is cheaper only on output price", () => {
    const noCacheTier = route({ id: "no-cache", inputPerM: 0.3, outputPerM: 0.5, tokensPerSecond: 100 });
    const cached = route({ id: "cached", inputPerM: 0.2, cacheReadPerM: 0.005, outputPerM: 0.6, tokensPerSecond: 100 });
    const shares = { uncached: 0.093, cached: 0.901, output: 0.006 };

    expect(rankRoutes([noCacheTier, cached])[0].route.id).toBe("no-cache");
    expect(rankRoutes([noCacheTier, cached], undefined, shares)[0].route.id).toBe("cached");
  });
});

describe("onwardFrom", () => {
  test("onwardFrom reports a reading third party as reads", () => {
    const thirdPartyReads: ModelHandling = {
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "reads",
    };
    expect(onwardFrom(thirdPartyReads)).toBe("reads");
  });

  test("an unrecorded third party leaves the row open rather than clean", () => {
    const thirdPartyUnknown: ModelHandling = {
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "unrecorded",
    };
    expect(onwardFrom(thirdPartyUnknown)).toBe("unknown");
  });
});

describe("formatRoute", () => {
  test("an unrecorded subprocessor stance is marked", () => {
    expect(formatRoute(route({ handling: undefined }))).toContain("sub?");
  });

  test("a recorded no-subprocessor answer is marked apart from an unrecorded one", () => {
    const clean: ModelHandling = {
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "none",
    };
    const line = formatRoute(route({ handling: clean }));
    expect(line).not.toMatch(/sub[?!]/);
  });

  test("content a subprocessor may read is marked apart from both", () => {
    const reading: ModelHandling = {
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "reads",
      thirdParty: "none",
    };
    expect(formatRoute(route({ handling: reading }))).toContain("sub!");
  });

  test("a campaign carries its list rates and end date", () => {
    const line = formatRoute(
      route({
        discountPercent: 50,
        listInputPerM: 0.4,
        listOutputPerM: 1.2,
        discountEndsAt: "2026-12-12T00:00:00Z",
      }),
    );
    expect(line).toContain("list $0.400/$1.200");
    expect(line).toContain("until 12-12");
  });

  test("a campaign with only one list rate prints no list price", () => {
    expect(formatRoute(route({ discountPercent: 50, listInputPerM: 0.4 }))).not.toContain("list");
  });

  test("a recurring price window is noted at the end of the row", () => {
    expect(formatRoute(route({ priceNote: "50% 22:00-06:00" }))).toMatch(/\(50% 22:00-06:00\)$/);
  });

  test("a non-standard tier and a discount are visible on the row", () => {
    const line = formatRoute(route({ tier: "flex", discountPercent: 50 }));
    expect(line).toContain("flex");
    expect(line).toContain("-50%");
  });

  test("a route with no cache tier prints the column as absent", () => {
    expect(formatRoute(route({ cacheReadPerM: undefined }))).toMatch(/\$0\.200\/\$0\.600\/\s+-/);
  });

  test("a long router and provider name are printed whole", () => {
    const line = formatRoute(route({ source: "gateway", provider: "Acme Hosting Ltd" }));
    expect(line).toContain("gateway");
    expect(line).toContain("Acme Hosting Ltd");
    expect(line.indexOf("host/model-a")).toBe(formatRoute(route()).indexOf("host/model-a"));
  });

  test("a two-digit rate is printed whole, even when it pushes the row", () => {
    const wide = formatRoute(route({ inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5 }));
    expect(wide).toContain("$15.000/$75.000/$1.500");
    expect(wide.indexOf("host/model-a")).toBe(formatRoute(route()).indexOf("host/model-a") + 2);
  });

  test("a quantization longer than its column is cut and marked", () => {
    const line = formatRoute(route({ quant: "fp8 int4" }));
    expect(line).toContain("fp8…");
    expect(line.indexOf("host/model-a")).toBe(formatRoute(route({ quant: "fp8" })).indexOf("host/model-a"));
  });

  test("a zero cache rate prints as zero, because it is a real price", () => {
    expect(formatRoute(route({ cacheReadPerM: 0 }))).toMatch(/\$0\.200\/\$0\.600\/\$0\.000/);
  });
});
