import { describe, expect, test } from "bun:test";
import type { ModelHandling } from "../shared/model-tags";
import type { Route } from "../shared/route-catalog";
import { needsRouteLookup, resolveAutoPickedTargets, resolveTarget, routeKey, targetRouteKey } from "./auto-pick";
import type { AttemptTarget } from "./target";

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
    source: "gateway",
    provider: "Acme Host",
    inputPerM: 1,
    outputPerM: 2,
    tokensPerSecond: 100,
    handling: clean,
    ...overrides,
  };
}

function target(overrides: Partial<AttemptTarget> = {}): AttemptTarget {
  return { ref: "gateway/acme/model-a", thinking: "high", ...overrides };
}

const base = {
  subagentAutoPick: true,
  routes: [] as Route[],
  hasModel: () => true,
};

describe("resolveTarget", () => {
  test("auto-pick is on by default and keeps the target provider for a pin route", () => {
    const endpoint = route({ pin: "acme/fp8", handling: undefined, zdrEligible: true });
    const resolved = resolveTarget(target(), { ...base, routes: [endpoint] });
    expect(resolved.ref).toBe("gateway/acme/model-a");
    expect(resolved.thinking).toBe("high");
    expect(resolved.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
    expect(resolved.route).toEqual({ source: "gateway", provider: "Acme Host", pin: "acme/fp8" });
  });

  test("a pin route falls back to the route source provider when the target provider cannot apply its pin", () => {
    const endpoint = route({ pin: "acme/fp8", handling: undefined, zdrEligible: true });
    const local = target({ ref: "local/acme/model-a" });
    const refused = resolveTarget(local, {
      ...base,
      routes: [endpoint],
      hasModel: () => true,
      baseUrlFor: () => "https://local.acme.example/v1",
    });
    expect(refused.ref).toBe("gateway/acme/model-a");
    expect(refused.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });

    const applied = resolveTarget(local, {
      ...base,
      routes: [endpoint],
      hasModel: () => true,
      baseUrlFor: () => "https://local.acme.example/v1",
      sources: [{ id: "gateway", appliesPinTo: (model) => model.provider === "local" }],
    });
    expect(applied.ref).toBe("local/acme/model-a");
    expect(applied.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
  });

  test("a pin route falls back to the route source provider when the target provider lacks the model", () => {
    const endpoint = route({ pin: "acme/fp8", handling: undefined, zdrEligible: true });
    const resolved = resolveTarget(target(), { ...base, routes: [endpoint], hasModel: () => false });
    expect(resolved.ref).toBe("gateway/acme/model-a");
    expect(resolved.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
    const otherSource = route({ source: "other", pin: "acme/fp8", handling: undefined, zdrEligible: true });
    const fallback = resolveTarget(target(), { ...base, routes: [otherSource], hasModel: () => false });
    expect(fallback.ref).toBe("other/acme/model-a");
    expect(fallback.pin).toEqual({ model: "acme/model-a", endpoint: "acme/fp8" });
  });

  test("a concrete route resolves through its source provider and carries no pin", () => {
    const concrete = route({ source: "other", provider: "Other Host", pin: undefined });
    const resolved = resolveTarget(target(), { ...base, routes: [concrete] });
    expect(resolved.ref).toBe("other/acme/model-a");
    expect(resolved.pin).toBeUndefined();
    expect(resolved.route).toEqual({ source: "other", provider: "Other Host" });
  });

  test("an explicit autoPick false keeps the ref literal even with routes", () => {
    expect(resolveTarget(target({ autoPick: false }), { ...base, routes: [route()] })).toEqual(
      target({ autoPick: false }),
    );
  });

  test("an explicit autoPick true overrides a disabled default", () => {
    const resolved = resolveTarget(target({ autoPick: true }), {
      ...base,
      subagentAutoPick: false,
      routes: [route()],
    });
    expect(resolved.route?.provider).toBe("Acme Host");
  });

  test("a disabled default leaves an unset target literal", () => {
    expect(resolveTarget(target(), { ...base, subagentAutoPick: false, routes: [route()] })).toEqual(target());
  });

  test("no eligible route keeps the original target", () => {
    const retained = route({ handling: { ...clean, retainsPrompts: true } });
    expect(resolveTarget(target(), { ...base, routes: [retained] })).toEqual(target());
  });

  test("a parent pin for the same model on a compatible provider wins over route auto-pick", () => {
    const parentPin = { model: "acme/model-a", endpoint: "beta/fp8" };
    const resolved = resolveTarget(target({ autoPick: false }), {
      ...base,
      parentPin,
      sources: [{ id: "gateway", appliesPinTo: () => true }],
      routes: [route({ pin: "acme/fp8", handling: undefined, zdrEligible: true })],
    });
    expect(resolved.pin).toEqual(parentPin);
    expect(resolved.route).toEqual({ source: "session", provider: "", pin: "beta/fp8" });
    expect(resolved.ref).toBe("gateway/acme/model-a");
  });

  test("a parent pin does not apply when the target provider cannot apply its pin", () => {
    const parentPin = { model: "acme/model-a", endpoint: "beta/fp8" };
    const local = target({ ref: "local/acme/model-a", autoPick: false });
    const resolved = resolveTarget(local, {
      ...base,
      parentPin,
      sources: [{ id: "gateway", appliesPinTo: (model) => model.provider === "gateway" }],
      baseUrlFor: () => "https://local.acme.example/v1",
    });
    expect(resolved).toEqual(local);
    expect(resolved.pin).toBeUndefined();
    expect(resolved.route).toBeUndefined();
  });

  test("a parent pin for another model is ignored", () => {
    const resolved = resolveTarget(target({ autoPick: false }), {
      ...base,
      parentPin: { model: "other/model-a", endpoint: "beta/fp8" },
    });
    expect(resolved).toEqual(target({ autoPick: false }));
  });

  test("a failed route is excluded and the next ranked route wins", () => {
    const first = route({ id: "acme/first", provider: "First", inputPerM: 0.1, outputPerM: 0.1 });
    const second = route({ id: "acme/second", provider: "Second", inputPerM: 1, outputPerM: 1 });
    const exclude = new Set([routeKey(first, "gateway")]);
    const resolved = resolveTarget(target(), { ...base, routes: [first, second], exclude });
    expect(resolved.ref).toBe("gateway/acme/second");
    expect(resolved.route?.provider).toBe("Second");
  });

  test("every route excluded returns the literal target", () => {
    const only = route();
    const exclude = new Set([routeKey(only, "gateway")]);
    expect(resolveTarget(target(), { ...base, routes: [only], exclude })).toEqual(target());
  });

  test("an unparseable ref passes through unchanged", () => {
    expect(resolveTarget({ ref: "orphan" }, { ...base, routes: [route()] })).toEqual({ ref: "orphan" });
  });
});

describe("resolveAutoPickedTargets", () => {
  test("resolves each target independently", () => {
    const resolved = resolveAutoPickedTargets(
      [target({ ref: "gateway/acme/model-a" }), target({ ref: "gateway/other/model-b" })],
      { ...base, routes: [route()] },
    );
    expect(resolved[0].route).toBeDefined();
    expect(resolved[1].route).toBeUndefined();
  });
});

describe("needsRouteLookup", () => {
  const sources = [{ id: "gateway", appliesPinTo: () => true }];

  test("true only when an unpinned target will actually look up a route", () => {
    expect(needsRouteLookup([target()], true)).toBe(true);
    expect(needsRouteLookup([target()], false)).toBe(false);
    expect(needsRouteLookup([target({ autoPick: true })], false)).toBe(true);
    expect(needsRouteLookup([target({ autoPick: false })], true)).toBe(false);
    expect(needsRouteLookup([target()], true, { model: "acme/model-a", endpoint: "acme/fp8" }, { sources })).toBe(
      false,
    );
    expect(needsRouteLookup([target()], true, { model: "other/model-a", endpoint: "acme/fp8" }, { sources })).toBe(
      true,
    );
    expect(
      needsRouteLookup(
        [target({ ref: "local/acme/model-a", autoPick: true })],
        true,
        { model: "acme/model-a", endpoint: "acme/fp8" },
        { sources: [{ id: "gateway", appliesPinTo: (model) => model.provider === "gateway" }] },
      ),
    ).toBe(true);
    expect(needsRouteLookup([{ ref: "orphan" }], true)).toBe(false);
  });
});

describe("targetRouteKey", () => {
  test("names an auto-picked route, not a session pin or a literal target", () => {
    const picked = resolveTarget(target(), {
      ...base,
      routes: [route({ pin: "acme/fp8", handling: undefined, zdrEligible: true })],
    });
    expect(targetRouteKey(picked)).toBe("gateway|gateway/acme/model-a|acme/fp8");
    expect(targetRouteKey(target())).toBeUndefined();
    const session = resolveTarget(target(), {
      ...base,
      parentPin: { model: "acme/model-a", endpoint: "beta/fp8" },
      sources: [{ id: "gateway", appliesPinTo: () => true }],
    });
    expect(targetRouteKey(session)).toBeUndefined();
  });
});
