import { describe, expect, test } from "bun:test";
import type { ModelHandling } from "./model-tags";
import {
  compactEndpointLabel,
  compareRoutes,
  formatRoute,
  onwardFrom,
  pricePerMillion,
  type Route,
  rankRoutes,
  routeLabel,
  routeReference,
  sortRoutes,
  zdrMark,
} from "./route-catalog";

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

  test("a down route ranks after every up route, whatever its score", () => {
    const down = route({ id: "down", up: false, outputPerM: 0.01, tokensPerSecond: 900 });
    const up = route({ id: "up", outputPerM: 10, tokensPerSecond: 1 });
    expect(rankRoutes([down, up]).map((row) => row.route.id)).toEqual(["up", "down"]);
    expect(sortRoutes([down, up]).map((row) => row.id)).toEqual(["up", "down"]);
    expect(compareRoutes(down, up)).toBeGreaterThan(0);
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

  test("the blend uses the discounted rates the row prints", () => {
    const line = formatRoute(
      route({
        inputPerM: 0.1,
        outputPerM: 0.3,
        cacheReadPerM: 0.0025,
        discountPercent: 50,
        listInputPerM: 0.2,
        listOutputPerM: 0.6,
      }),
      { uncached: 0.25, cached: 0.7, output: 0.05 },
    );
    expect(line).toContain("$0.100/$0.300/$0.003 $0.042");
  });

  test("a recurring price window is noted at the end of the row", () => {
    expect(formatRoute(route({ priceNote: "50% 22:00-06:00" }))).toMatch(/\(50% 22:00-06:00\)$/);
  });

  test("a non-standard tier and a discount are visible on the row", () => {
    const line = formatRoute(route({ tier: "flex", discountPercent: 50 }));
    expect(line).toContain("flex");
    expect(line).toContain("-50%");
  });

  test("an absent tier or campaign reserves no padding", () => {
    const plain = formatRoute(route()).length;
    expect(formatRoute(route({ tier: "flex" })).length).toBe(plain + 4);
    expect(formatRoute(route({ discountPercent: 50 })).length).toBe(plain + 4);
  });

  test("a route with no cache tier prints the column as absent", () => {
    expect(formatRoute(route({ cacheReadPerM: undefined }))).toMatch(/\$0\.200\/\$0\.600\/\s+-/);
  });

  test("the blended cell prices a million tokens at the given mix", () => {
    const cacheHeavy = formatRoute(route(), { uncached: 0.1, cached: 0.85, output: 0.05 });
    const outputHeavy = formatRoute(route(), { uncached: 0.1, cached: 0.05, output: 0.85 });
    expect(cacheHeavy).toContain("$0.200/$0.600/$0.005 $0.054");
    expect(outputHeavy).toContain("$0.200/$0.600/$0.005 $0.530");
  });

  test("the blended cell is absent without a workload mix", () => {
    expect(formatRoute(route())).toContain("$0.005      -");
  });

  test("a route without a cache tier prices the cached share at input in the blend", () => {
    const line = formatRoute(route({ cacheReadPerM: undefined }), { uncached: 0.1, cached: 0.85, output: 0.05 });
    expect(line).toContain("$0.220");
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

  test("speed, its window, TTFT and context are always printed", () => {
    const line = formatRoute(
      route({ tokensPerSecond: 113.4, speedWindow: "30m", ttftMs: 607, contextLength: 1_048_576 }),
    );
    expect(line).toContain("113 t/s 30m");
    expect(line).toContain("607ms");
    expect(line).toContain("1.0M");
  });

  test("a slow TTFT switches to seconds and absent metrics print as dashes", () => {
    const slow = formatRoute(route({ ttftMs: 1348.5, contextLength: 128_000 }));
    expect(slow).toContain("1.3s");
    expect(slow).toContain("128k");
    const blind = formatRoute(route());
    expect(blind).toMatch(/- +- +-/);
  });

  test("a speed with no window is printed without one", () => {
    expect(formatRoute(route({ tokensPerSecond: 45 }))).toContain("45 t/s");
    expect(formatRoute(route({ tokensPerSecond: 45 }))).not.toContain("45 t/s 30m");
  });

  test("an endpoint row prints its compact label and data-policy mark instead of the full tag", () => {
    const line = formatRoute(
      route({
        id: "acme/model-a",
        provider: "Acme",
        quant: "fp8",
        pin: "acme/fp8/priority",
        zdrEligible: true,
      }),
    );
    expect(line).toContain("acme/model-a~priority zdr");
    expect(line).not.toContain("acme/fp8/priority");
  });

  test("safety retention, ineligibility, unknown eligibility and a down endpoint are marked", () => {
    const base = { id: "acme/model", pin: "acme/fp8" };
    expect(formatRoute(route({ ...base, zdrEligible: true, safetyRetention: true }))).toContain("acme/model zdr-sr");
    expect(formatRoute(route({ ...base, zdrEligible: false }))).toContain("acme/model no-zdr");
    expect(formatRoute(route({ ...base, zdrEligible: undefined }))).toContain("acme/model zdr?");
    expect(formatRoute(route({ ...base, zdrEligible: true, up: false }))).toContain("acme/model zdr DOWN");
  });
});

describe("endpoint labels and policy marks", () => {
  test("the compact label drops the provider slug and quantization segments", () => {
    expect(compactEndpointLabel("acme/model-a", "acme/fp8/priority")).toBe("acme/model-a~priority");
    expect(compactEndpointLabel("acme/model-a", "beta/us")).toBe("acme/model-a~us");
    expect(compactEndpointLabel("acme/model-a", "beta/spot/flex")).toBe("acme/model-a~spot/flex");
    expect(compactEndpointLabel("acme/model-a", "acme/fp8")).toBe("acme/model-a");
    expect(compactEndpointLabel("acme/model-a", "acme")).toBe("acme/model-a");
  });

  test("routeLabel uses the id for model routes and the compact label for pinned endpoints", () => {
    expect(routeLabel({ id: "host/model-a" })).toBe("host/model-a");
    expect(routeLabel({ id: "acme/model", pin: "acme/fp8/flex" })).toBe("acme/model~flex");
  });

  test("routeReference names source, model and full endpoint for notices", () => {
    expect(routeReference({ source: "acme", id: "host/model-a" })).toBe("host/model-a");
    expect(routeReference({ source: "gateway", id: "acme/model", pin: "acme/fp8/flex" })).toBe(
      "gateway/acme/model pinned acme/fp8/flex",
    );
  });

  test("zdrMark is absent for routes without an endpoint pin", () => {
    expect(zdrMark({})).toBeUndefined();
    expect(zdrMark({ pin: "acme/fp8", zdrEligible: true })).toBe("zdr");
  });
});

describe("pricePerMillion", () => {
  test("converts per-token strings and rejects unusable values", () => {
    expect(pricePerMillion("0.000000112")).toBeCloseTo(0.112, 6);
    expect(pricePerMillion("0")).toBe(0);
    expect(pricePerMillion(undefined)).toBeUndefined();
    expect(pricePerMillion("  ")).toBeUndefined();
    expect(pricePerMillion("dynamic")).toBeUndefined();
    expect(pricePerMillion("-1")).toBeUndefined();
  });
});

describe("compareRoutes", () => {
  test("breaks ties on id, then endpoint pin, then provider", () => {
    expect(compareRoutes(route({ id: "a" }), route({ id: "b" }))).toBeLessThan(0);
    expect(compareRoutes(route({ id: "a", pin: "x/fp8" }), route({ id: "a", pin: "y/fp8" }))).toBeLessThan(0);
    expect(
      compareRoutes(
        route({ id: "a", pin: "x/fp8", provider: "Acme" }),
        route({ id: "a", pin: "x/fp8", provider: "Beta" }),
      ),
    ).toBeLessThan(0);
  });

  test("a pin tie-break keeps two endpoints of one model deterministic", () => {
    const ranked = rankRoutes([
      route({ id: "m", pin: "beta/fp8", provider: "Beta", outputPerM: 1, tokensPerSecond: 100 }),
      route({ id: "m", pin: "alpha/fp8", provider: "Alpha", outputPerM: 1, tokensPerSecond: 100 }),
    ]);
    expect(ranked.map((row) => row.route.pin)).toEqual(["alpha/fp8", "beta/fp8"]);
  });
});
