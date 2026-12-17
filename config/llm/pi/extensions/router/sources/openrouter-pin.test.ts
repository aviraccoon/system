import { describe, expect, test } from "bun:test";
import type { RoutePin } from "../../shared/route-pin";
import { activePin, applyPin, isOpenRouterModel, openrouter, pinVerdict, zdrAsserted } from "./openrouter";

const pin: RoutePin = { model: "acme/model-a", endpoint: "acme/fp8" };

describe("isOpenRouterModel", () => {
  test("accepts the provider prefix and a gateway baseUrl", () => {
    expect(isOpenRouterModel({ provider: "openrouter-acme" })).toBe(true);
    expect(isOpenRouterModel({ provider: "openrouter-acme-two" })).toBe(true);
    expect(isOpenRouterModel({ provider: "custom", baseUrl: "https://gateway.acme.example/openrouter.ai/v1" })).toBe(
      true,
    );
  });

  test("rejects other providers and a missing model", () => {
    expect(isOpenRouterModel({ provider: "other" })).toBe(false);
    expect(isOpenRouterModel({ provider: "local", baseUrl: "https://api.acme.example/v1" })).toBe(false);
    expect(isOpenRouterModel(undefined)).toBe(false);
  });
});

describe("activePin", () => {
  test("applies only on the pinned model through a gateway provider", () => {
    expect(activePin(pin, { id: pin.model, provider: "openrouter-acme" })).toEqual(pin);
    expect(
      activePin(pin, { id: pin.model, provider: "custom", baseUrl: "https://gateway.acme.example/openrouter.ai/v1" }),
    ).toEqual(pin);
  });

  test("is inactive on another model, another provider, or with no pin", () => {
    expect(activePin(pin, { id: "other/model", provider: "openrouter-acme" })).toBeUndefined();
    expect(activePin(pin, { id: pin.model, provider: "other" })).toBeUndefined();
    expect(activePin(undefined, { id: pin.model, provider: "openrouter-acme" })).toBeUndefined();
  });
});

describe("applyPin", () => {
  test("merges into the routing object pi built, keeping every configured key", () => {
    const payload = {
      model: pin.model,
      provider: {
        zdr: true,
        data_collection: "deny",
        sort: "price",
        preferred_min_throughput: { p50: 40, p90: 50 },
        only: ["beta"],
        allow_fallbacks: true,
      },
    };
    const pinned = applyPin(payload, pin) as { provider: Record<string, unknown> };
    expect(pinned.provider).toEqual({
      zdr: true,
      data_collection: "deny",
      sort: "price",
      preferred_min_throughput: { p50: 40, p90: 50 },
      only: [pin.endpoint],
      allow_fallbacks: false,
      require_parameters: true,
    });
  });

  test("leaves the caller's payload untouched", () => {
    const payload = { provider: { zdr: true }, model: "x" };
    applyPin(payload, pin);
    expect(payload.provider).toEqual({ zdr: true });
  });

  test("creates the routing object when the payload has none", () => {
    expect(applyPin({ model: "x" }, pin)).toEqual({
      model: "x",
      provider: { only: [pin.endpoint], allow_fallbacks: false, require_parameters: true },
    });
  });

  test("an absent pin or a payload that is not an object passes through", () => {
    const payload = { provider: { zdr: true } };
    expect(applyPin(payload, undefined)).toBe(payload);
    expect(applyPin("not a payload", pin)).toBe("not a payload");
    expect(applyPin([1, 2], pin)).toEqual([1, 2]);
  });
});

describe("zdrAsserted", () => {
  test("reads the zdr flag out of the composed routing compat", () => {
    expect(zdrAsserted({ compat: { openRouterRouting: { zdr: true, data_collection: "deny" } } })).toBe(true);
  });

  test("false for a model without the assertion, and for shapes it cannot read", () => {
    expect(zdrAsserted(undefined)).toBe(false);
    expect(zdrAsserted({})).toBe(false);
    expect(zdrAsserted({ compat: {} })).toBe(false);
    expect(zdrAsserted({ compat: { openRouterRouting: {} } })).toBe(false);
    expect(zdrAsserted({ compat: { openRouterRouting: { zdr: false } } })).toBe(false);
    expect(zdrAsserted({ compat: { supportsStrictMode: false } })).toBe(false);
    expect(zdrAsserted({ compat: "nonsense" })).toBe(false);
  });
});

describe("pinVerdict", () => {
  const candidate = {
    model: pin.model,
    endpoint: pin.endpoint,
    label: "acme/model-a~flex",
    zdrEligible: true,
  };

  test("a non-ZDR endpoint is refused when the model asserts zdr", () => {
    const verdict = pinVerdict({ ...candidate, zdrEligible: false }, true);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toContain(candidate.label);
      expect(verdict.reason).toContain(candidate.model);
      expect(verdict.reason).toContain("404");
      expect(verdict.reason).toContain("settings/privacy");
    }
  });

  test("an eligible ZDR endpoint is applied without a warning", () => {
    expect(pinVerdict(candidate, true)).toEqual({ ok: true });
  });

  test("a safety-retention endpoint is still ZDR-eligible and applies", () => {
    expect(pinVerdict({ ...candidate, safetyRetention: true }, true)).toEqual({ ok: true });
  });

  test("unknown eligibility applies with a warning", () => {
    const verdict = pinVerdict({ ...candidate, zdrEligible: undefined }, true);
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.warning).toContain("eligibility unknown");
  });

  test("without the zdr assertion every endpoint is allowed", () => {
    expect(pinVerdict({ ...candidate, zdrEligible: false }, false)).toEqual({ ok: true });
  });
});

describe("appliesPinTo", () => {
  test("the source applies pin routes to gateway providers and rejects others", () => {
    expect(openrouter.appliesPinTo?.({ provider: "openrouter-acme" })).toBe(true);
    expect(
      openrouter.appliesPinTo?.({ provider: "custom", baseUrl: "https://gateway.acme.example/openrouter.ai/v1" }),
    ).toBe(true);
    expect(openrouter.appliesPinTo?.({ provider: "local" })).toBe(false);
  });
});
