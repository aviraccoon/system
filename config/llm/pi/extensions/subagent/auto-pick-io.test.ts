import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RouteSource } from "../router/sources/types";
import type { Route } from "../shared/route-catalog";
import { pinEntryData, ROUTER_PIN_ENTRY_TYPE } from "../shared/route-pin";
import type { RouterState } from "../shared/router-state";
import { prepareAttemptTargets, retryAttemptTarget } from "./auto-pick-io";
import type { AttemptTarget } from "./target";

function route(overrides: Partial<Route> = {}): Route {
  return {
    id: "acme/model-a",
    model: "model-a",
    source: "gateway",
    provider: "Acme Host",
    inputPerM: 1,
    outputPerM: 2,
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

function ctx(options: { branch?: unknown[]; model?: { id: string; provider: string; baseUrl: string } } = {}) {
  const model = options.model ?? { id: "acme/model-a", provider: "gateway", baseUrl: "https://gw.acme.example/v1" };
  return {
    sessionManager: { getBranch: () => options.branch ?? [] },
    modelRegistry: {
      find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
      getApiKeyForProvider: async () => "k",
    },
  } as unknown as ExtensionContext;
}

const target: AttemptTarget = { ref: "gateway/acme/model-a", thinking: "high" };
const enabled: RouterState = { autoPick: true, subagentAutoPick: true };
const disabled: RouterState = { autoPick: true, subagentAutoPick: false };

function deps(overrides: Partial<Parameters<typeof prepareAttemptTargets>[2]> = {}) {
  const calls: string[] = [];
  const loaded: Array<{ id: string; provider: string; baseUrl?: string }> = [];
  return {
    calls,
    loaded,
    deps: {
      loadRouterState: () => enabled,
      sources: [
        {
          id: "gateway",
          title: "Gateway",
          appliesPinTo: (model: { provider: string }) => model.provider === "gateway",
          routes: async () => [],
        },
      ],
      loadRoutes: async (_ctx: ExtensionContext, current: { id: string; provider: string; baseUrl?: string }) => {
        calls.push("loadRoutes");
        loaded.push(current);
        return [route({ pin: "acme/fp8", handling: undefined, zdrEligible: true })];
      },
      shares: () => {
        calls.push("shares");
        return { uncached: 1, cached: 0, output: 1 };
      },
      ...overrides,
    },
  };
}

describe("prepareAttemptTargets", () => {
  test("resolves an auto target from routes loaded for its own model", async () => {
    const { deps: d, calls, loaded } = deps();
    const [resolved] = await prepareAttemptTargets([target], ctx(), d);
    expect(calls).toEqual(["loadRoutes", "shares"]);
    expect(loaded).toEqual([{ id: "acme/model-a", provider: "gateway", baseUrl: "https://gw.acme.example/v1" }]);
    expect(resolved.ref).toBe("gateway/acme/model-a");
    expect(resolved.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
    expect(resolved.route).toEqual({ source: "gateway", provider: "Acme Host", pin: "acme/fp8" });
  });

  test("skips loading routes and shares when the default is off and nobody opted in", async () => {
    const { deps: d, calls } = deps({ loadRouterState: () => disabled });
    const [resolved] = await prepareAttemptTargets([target], ctx(), d);
    expect(calls).toEqual([]);
    expect(resolved).toEqual(target);
  });

  test("an explicit autoPick true still loads routes when the default is off", async () => {
    const { deps: d, calls } = deps({ loadRouterState: () => disabled });
    const [resolved] = await prepareAttemptTargets([{ ...target, autoPick: true }], ctx(), d);
    expect(calls).toEqual(["loadRoutes", "shares"]);
    expect(resolved.route).toBeDefined();
  });

  test("inherits a parent session pin without loading routes", async () => {
    const branch = [
      {
        type: "custom",
        customType: ROUTER_PIN_ENTRY_TYPE,
        data: pinEntryData({ model: "acme/model-a", endpoint: "beta/fp8" }),
      },
    ];
    const { deps: d, calls } = deps();
    const [resolved] = await prepareAttemptTargets([{ ...target, autoPick: false }], ctx({ branch }), d);
    expect(calls).toEqual([]);
    expect(resolved.route).toEqual({ source: "session", provider: "", pin: "beta/fp8" });
    expect(resolved.pin).toEqual({ model: "acme/model-a", endpoint: "beta/fp8" });
  });

  test("ignores a parent pin when the target provider cannot apply it", async () => {
    const branch = [
      {
        type: "custom",
        customType: ROUTER_PIN_ENTRY_TYPE,
        data: pinEntryData({ model: "acme/model-a", endpoint: "beta/fp8" }),
      },
    ];
    const local = { id: "acme/model-a", provider: "local", baseUrl: "https://local.acme.example/v1" };
    const { deps: d, calls } = deps();
    const [resolved] = await prepareAttemptTargets(
      [{ ...target, ref: "local/acme/model-a" }],
      ctx({ branch, model: local }),
      d,
    );
    expect(calls).toEqual(["loadRoutes", "shares"]);
    expect(resolved.route).toEqual({ source: "gateway", provider: "Acme Host", pin: "acme/fp8" });
    expect(resolved.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
    expect(resolved.ref).toBe("gateway/acme/model-a");
  });

  test("a rejected route load falls back to literal targets without a workload scan", async () => {
    const { deps: d, calls } = deps({
      loadRoutes: async () => {
        throw new Error("catalogue down");
      },
    });
    const [resolved] = await prepareAttemptTargets([target], ctx(), d);
    expect(calls).toEqual([]);
    expect(resolved).toEqual(target);
  });

  test("an empty route list skips the workload scan", async () => {
    const { deps: d, calls } = deps({ loadRoutes: async () => [] });
    const [resolved] = await prepareAttemptTargets([target], ctx(), d);
    expect(calls).toEqual([]);
    expect(resolved).toEqual(target);
  });

  test("a model missing from the registry skips route loading", async () => {
    const { deps: d, calls } = deps();
    const [resolved] = await prepareAttemptTargets(
      [target],
      ctx({ model: { id: "other", provider: "gateway", baseUrl: "https://gw.acme.example/v1" } }),
      d,
    );
    expect(calls).toEqual([]);
    expect(resolved).toEqual(target);
  });

  test("excluded routes are skipped on retry", async () => {
    const first = route({ id: "acme/first", provider: "First", inputPerM: 0.1, outputPerM: 0.1 });
    const second = route({ id: "acme/second", provider: "Second", inputPerM: 1, outputPerM: 1 });
    const { deps: d } = deps({ loadRoutes: async () => [first, second] });
    const [resolved] = await prepareAttemptTargets([target], ctx(), {
      ...d,
      exclude: new Set(["gateway|gateway/acme/first|"]),
    });
    expect(resolved.ref).toBe("gateway/acme/second");
  });

  test("empty targets touch neither state nor routes", async () => {
    let read = false;
    const resolved = await prepareAttemptTargets([], ctx(), {
      loadRouterState: () => {
        read = true;
        return enabled;
      },
    });
    expect(resolved).toEqual([]);
    expect(read).toBe(false);
  });

  test("default route loading collects configured sources for the target model", async () => {
    const calls: string[] = [];
    const source: RouteSource = {
      id: "gateway",
      title: "Gateway",
      appliesPinTo: () => true,
      routes: async (options) => {
        calls.push(`current:${options?.current?.provider}/${options?.current?.id}`);
        calls.push(`key:${await options?.apiKey?.("gateway")}`);
        calls.push(`signal:${Boolean(options?.signal)}`);
        return [route({ pin: "acme/fp8", handling: undefined, zdrEligible: true })];
      },
    };
    const [resolved] = await prepareAttemptTargets([target], ctx(), {
      loadRouterState: () => enabled,
      sources: [source],
      shares: () => undefined,
    });
    expect(calls).toEqual(["current:gateway/acme/model-a", "key:k", "signal:true"]);
    expect(resolved.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
    expect(resolved.route).toEqual({ source: "gateway", provider: "Acme Host", pin: "acme/fp8" });
  });
});

describe("retryAttemptTarget", () => {
  const first = route({ id: "acme/first", provider: "First", inputPerM: 0.1, outputPerM: 0.1 });
  const second = route({ id: "acme/second", provider: "Second", inputPerM: 1, outputPerM: 1 });
  const initial: AttemptTarget = {
    ref: "gateway/acme/first",
    route: { source: "gateway", provider: "First" },
  };

  test("re-resolves an auto-picked route with the failed one excluded", async () => {
    const calls: string[] = [];
    const retried = await retryAttemptTarget(target, initial, new Set(["gateway|gateway/acme/first|"]), ctx(), {
      loadRouterState: () => enabled,
      loadRoutes: async () => {
        calls.push("loadRoutes");
        return [first, second];
      },
      shares: () => ({ uncached: 1, cached: 0, output: 1 }),
    });
    expect(calls).toEqual(["loadRoutes"]);
    expect(retried.ref).toBe("gateway/acme/second");
  });

  test("keeps a routed target whose own route did not fail", async () => {
    let loaded = false;
    const retried = await retryAttemptTarget(target, initial, new Set(["gateway|gateway/acme/other|"]), ctx(), {
      loadRouterState: () => enabled,
      loadRoutes: async () => {
        loaded = true;
        return [first, second];
      },
    });
    expect(retried).toBe(initial);
    expect(loaded).toBe(false);
  });

  test("keeps a session pin, a literal target, and an initial route when nothing failed", async () => {
    let loaded = false;
    const deps = {
      loadRouterState: () => enabled,
      loadRoutes: async () => {
        loaded = true;
        return [first, second];
      },
    };
    const sessionPin: AttemptTarget = {
      ref: "gateway/acme/model-a",
      route: { source: "session", provider: "", pin: "beta/fp8" },
    };
    expect(await retryAttemptTarget(target, sessionPin, new Set(["x"]), ctx(), deps)).toBe(sessionPin);
    expect(await retryAttemptTarget(target, target, new Set(["x"]), ctx(), deps)).toBe(target);
    expect(await retryAttemptTarget(target, initial, new Set(), ctx(), deps)).toBe(initial);
    expect(await retryAttemptTarget(target, undefined, new Set(["x"]), ctx(), deps)).toBe(target);
    expect(loaded).toBe(false);
  });
});
