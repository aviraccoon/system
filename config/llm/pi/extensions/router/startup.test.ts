import { describe, expect, test } from "bun:test";
import type { ModelHandling } from "../shared/model-tags";
import type { Route } from "../shared/route-catalog";
import { bestRouteForModel, pickAtStartup, routesForModel, type StartupPick, shouldPickOnStart } from "./startup";

function route(overrides: Partial<Route> = {}): Route {
  return {
    id: "acme/model-alpha",
    model: "model-alpha",
    source: "acme",
    provider: "Acme",
    inputPerM: 0.2,
    outputPerM: 0.6,
    cacheReadPerM: 0.005,
    tokensPerSecond: 100,
    handling: {
      inferenceLocation: "EU",
      trainsOnPrompts: false,
      retainsPrompts: false,
      moderation: "off",
      subprocessors: "none",
      thirdParty: "none",
    },
    ...overrides,
  };
}

describe("shouldPickOnStart", () => {
  test("a fresh session picks, a continued one does not", () => {
    expect(shouldPickOnStart("startup")).toBe(true);
    expect(shouldPickOnStart("new")).toBe(true);
    expect(shouldPickOnStart("resume")).toBe(false);
    expect(shouldPickOnStart("fork")).toBe(false);
    expect(shouldPickOnStart("reload")).toBe(false);
  });
});

describe("routesForModel", () => {
  const routes = [
    route({ id: "host/model-alpha", source: "a" }),
    route({ id: "vendor/model-alpha", model: "model-alpha", source: "b" }),
    route({ id: "other", model: "other-model", source: "c" }),
  ];

  test("matches a route id, a bare checkpoint, and a vendor-prefixed id", () => {
    // A bare checkpoint or a prefixed id both name every route serving it.
    expect(routesForModel(routes, "other").map((r) => r.source)).toEqual(["c"]);
    expect(routesForModel(routes, "model-alpha").map((r) => r.source)).toEqual(["a", "b"]);
    expect(routesForModel(routes, "gateway/model-alpha").map((r) => r.source)).toEqual(["a", "b"]);
  });

  test("an unrelated model matches nothing", () => {
    expect(routesForModel(routes, "other-model-x")).toEqual([]);
  });
});

describe("bestRouteForModel", () => {
  const retained: ModelHandling = {
    trainsOnPrompts: false,
    retainsPrompts: true,
    moderation: "off",
    subprocessors: "none",
    thirdParty: "none",
  };
  const unrecorded: ModelHandling = { ...retained, retainsPrompts: false, subprocessors: "unrecorded" };
  const reading: ModelHandling = { ...retained, retainsPrompts: false, thirdParty: "reads" };

  test("picks the top-ranked route for that checkpoint", () => {
    const routes = [
      route({ id: "slow", source: "a", tokensPerSecond: 5 }),
      route({ id: "fast", source: "b", tokensPerSecond: 500 }),
      route({ id: "unrelated", model: "other-model", source: "c", tokensPerSecond: 9_000 }),
    ];
    expect(bestRouteForModel(routes, "model-alpha", undefined)?.id).toBe("fast");
  });

  test("no route for the checkpoint yields nothing", () => {
    expect(bestRouteForModel([route()], "gateway/unknown-model")).toBeUndefined();
  });

  test("a cheaper flex row never becomes the session default", () => {
    const routes = [
      route({ id: "flex", source: "a", tier: "flex", outputPerM: 0.01, tokensPerSecond: 500 }),
      route({ id: "standard", source: "b", outputPerM: 1, tokensPerSecond: 100 }),
    ];
    expect(bestRouteForModel(routes, "model-alpha")?.id).toBe("standard");
  });

  test("a faster route whose host records retention is never picked automatically", () => {
    const routes = [
      route({ id: "quick", source: "a", tokensPerSecond: 900, handling: retained }),
      route({ id: "slow", source: "b", tokensPerSecond: 10 }),
    ];
    expect(bestRouteForModel(routes, "model-alpha")?.id).toBe("slow");
  });

  test("an unrecorded host is not picked automatically", () => {
    const routes = [
      route({ id: "unknown", source: "a", tokensPerSecond: 900, handling: unrecorded }),
      route({ id: "known", source: "b", tokensPerSecond: 10 }),
    ];
    expect(bestRouteForModel(routes, "model-alpha")?.id).toBe("known");
  });

  test("when nothing is zdr there is no automatic pick", () => {
    const routes = [route({ id: "only", handling: reading })];
    expect(bestRouteForModel(routes, "model-alpha")).toBeUndefined();
  });
});

describe("pickAtStartup", () => {
  function picker(overrides: Partial<StartupPick> = {}) {
    const events: string[] = [];
    const applied: string[] = [];
    let fetches = 0;
    let reads = 0;
    const { fetchRoutes: fetchOverride, ...rest } = overrides;
    const pick: StartupPick = {
      reason: "startup",
      mode: "tui",
      autoPick: () => {
        reads++;
        return true;
      },
      current: { id: "model-alpha", provider: "gateway" },
      fetchRoutes: async () => {
        fetches++;
        return fetchOverride
          ? fetchOverride()
          : [route({ id: "host/model-alpha", source: "host", tokensPerSecond: 100 })];
      },
      cachedRoutes: () => undefined,
      apply: async (candidate) => {
        applied.push(candidate.id);
        return true;
      },
      notify: (message) => events.push(message),
      status: (text) => events.push(`status:${text ?? "off"}`),
      ...rest,
    };
    return {
      pick,
      events,
      applied,
      fetches: () => fetches,
      reads: () => reads,
    };
  }

  test("applies the fresh pick and says which source it came from", async () => {
    const { pick, applied, events } = picker();
    expect((await pickAtStartup(pick))?.id).toBe("host/model-alpha");
    expect(applied).toEqual(["host/model-alpha"]);
    expect(events).toEqual(["status:router: fetching routes", "status:off", "router: host/model-alpha (fresh)"]);
  });

  test("a failed fetch falls back to the cache without fetching again", async () => {
    const { pick, events, fetches } = picker({
      fetchRoutes: async () => {
        throw new Error("timed out");
      },
      cachedRoutes: () => [route({ id: "host/model-alpha", source: "host" })],
    });
    expect((await pickAtStartup(pick))?.id).toBe("host/model-alpha");
    expect(fetches()).toBe(1);
    expect(events).toContain("router: host/model-alpha (cached)");
  });

  test("an empty fresh result also reads the cache", async () => {
    const { pick, events } = picker({
      fetchRoutes: async () => [],
      cachedRoutes: () => [route({ id: "host/model-alpha", source: "host" })],
    });
    expect(await pickAtStartup(pick)).toBeDefined();
    expect(events).toContain("router: host/model-alpha (cached)");
  });

  test("nothing fresh and nothing cached leaves the model alone", async () => {
    const { pick, applied, events } = picker({ fetchRoutes: async () => [] });
    expect(await pickAtStartup(pick)).toBeUndefined();
    expect(applied).toEqual([]);
    expect(events).toEqual(["status:router: fetching routes", "status:off"]);
  });

  test("a route already active on its own provider is left alone", async () => {
    const { pick, applied, events } = picker({
      current: { id: "host/model-alpha", provider: "host" },
    });
    expect(await pickAtStartup(pick)).toBeUndefined();
    expect(applied).toEqual([]);
    expect(events).not.toContain("router: host/model-alpha (fresh)");
  });

  test("the same id on another provider still switches", async () => {
    const { pick, applied } = picker({ current: { id: "host/model-alpha", provider: "gateway" } });
    expect(await pickAtStartup(pick)).toBeDefined();
    expect(applied).toEqual(["host/model-alpha"]);
  });

  test("a refused switch warns instead of failing the session", async () => {
    const { pick, events } = picker({ apply: async () => false });
    expect(await pickAtStartup(pick)).toBeUndefined();
    expect(events).toContain("router: could not switch to host/model-alpha");
  });

  test("a continued session or a non-interactive mode fetches nothing", async () => {
    for (const overrides of [{ reason: "resume" as const }, { reason: "fork" as const }, { mode: "rpc" as const }]) {
      const { pick, events, fetches, reads } = picker(overrides);
      expect(await pickAtStartup(pick)).toBeUndefined();
      expect(events).toEqual([]);
      expect(fetches()).toBe(0);
      expect(reads()).toBe(0);
    }
  });

  test("auto-pick off fetches nothing even on a fresh session", async () => {
    const { pick, fetches } = picker({ autoPick: () => false });
    expect(await pickAtStartup(pick)).toBeUndefined();
    expect(fetches()).toBe(0);
  });
});
