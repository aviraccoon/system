import { describe, expect, test } from "bun:test";
import type { ModelHandling } from "../shared/model-tags";
import type { Route } from "../shared/route-catalog";
import { bestRouteForModel, rankedAutoRoutes, routeProviderFor, sourceAcceptsPin } from "../shared/route-select";

const clean: ModelHandling = {
  inferenceLocation: "EU",
  trainsOnPrompts: false,
  retainsPrompts: false,
  moderation: "off",
  subprocessors: "none",
  thirdParty: "none",
};

function route(overrides: Partial<Route> = {}): Route {
  return {
    id: "acme/model-a",
    model: "model-a",
    source: "source-a",
    provider: "Acme",
    inputPerM: 1,
    outputPerM: 2,
    tokensPerSecond: 100,
    handling: clean,
    ...overrides,
  };
}

describe("rankedAutoRoutes", () => {
  test("ranks standard clean routes only, best first", () => {
    const keptCheap = route({ id: "acme/cheap", provider: "Cheap", inputPerM: 0.1, outputPerM: 0.1 });
    const keptFast = route({ id: "acme/fast", provider: "Fast", tokensPerSecond: 500 });
    const flex = route({ id: "acme/flex", tier: "flex", inputPerM: 0.01, outputPerM: 0.01 });
    const retained = route({
      id: "acme/retained",
      handling: { ...clean, retainsPrompts: true },
    });
    const pinned = route({
      id: "acme/pinned",
      pin: "acme/fp8",
      handling: undefined,
      zdrEligible: true,
      inputPerM: 0.01,
      outputPerM: 0.01,
      tokensPerSecond: 500,
    });
    const routes = [retained, flex, keptCheap, keptFast, pinned];
    const ranked = rankedAutoRoutes(routes, "acme/model-a");
    expect(ranked.map((r) => r.id)).toEqual(["acme/pinned", "acme/cheap", "acme/fast"]);
    expect(bestRouteForModel(routes, "acme/model-a")?.id).toBe("acme/pinned");
  });
});

describe("sourceAcceptsPin", () => {
  test("an unset policy matches its own provider id only", () => {
    const source = { id: "source-a" };
    expect(sourceAcceptsPin({ provider: "source-a" }, source)).toBe(true);
    expect(sourceAcceptsPin({ provider: "other" }, source)).toBe(false);
    expect(sourceAcceptsPin({ provider: "source-a" }, { id: "source-a", appliesPinTo: () => false })).toBe(false);
  });
});

describe("routeProviderFor", () => {
  test("a pin-based route keeps a target provider when the source policy applies its pin", () => {
    const r = route({ id: "acme/model-a", source: "source-a", pin: "acme/fp8" });
    const sources = [{ id: "source-a", appliesPinTo: () => true }];
    expect(routeProviderFor(r, { provider: "gateway-two" }, () => true, sources)).toBe("gateway-two");
    expect(routeProviderFor(r, { provider: "gateway-two" }, () => false, sources)).toBe("source-a");
  });

  test("a pin-based route falls back to its source when no policy allows the target provider", () => {
    const r = route({ id: "acme/model-a", source: "source-a", pin: "acme/fp8" });
    expect(routeProviderFor(r, { provider: "gateway-two" }, () => true, [])).toBe("source-a");
    expect(routeProviderFor(r, { provider: "gateway-two" }, () => true, [{ id: "source-a" }])).toBe("source-a");
    expect(
      routeProviderFor(r, { provider: "gateway-two" }, () => true, [{ id: "source-a", appliesPinTo: () => false }]),
    ).toBe("source-a");
    expect(routeProviderFor(r, { provider: "source-a" }, () => true, [])).toBe("source-a");
  });

  test("a concrete route uses its source provider even when the target provider serves the id", () => {
    const r = route({ id: "host/model-a", source: "source-b" });
    expect(routeProviderFor(r, { provider: "gateway-two" }, () => true, [])).toBe("source-b");
  });
});
