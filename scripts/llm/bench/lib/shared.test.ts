import { describe, expect, test } from "bun:test";
import { makeRng, pick, resolveEndpoint, thinkingFlag } from "./shared";

describe("thinkingFlag", () => {
  test("accepts every level in the vocabulary", () => {
    for (const level of ["omit", "none", "low", "medium", "high", "xhigh"]) {
      expect(thinkingFlag(level)).toBe(level as ReturnType<typeof thinkingFlag>);
    }
  });

  test("defaults to omitting the field when unset", () => {
    expect(thinkingFlag(undefined)).toBe("omit");
    expect(thinkingFlag("  ")).toBe("omit");
  });

  test("accepts omit, which says nothing about thinking", () => {
    expect(thinkingFlag("omit")).toBe("omit");
  });

  test("refuses a level it does not know, rather than adjusting it", () => {
    expect(() => thinkingFlag("max")).toThrow();
    expect(() => thinkingFlag("HIGH")).toThrow();
  });
});

describe("resolveEndpoint", () => {
  test("refuses to run without a base URL, rather than failing later", () => {
    // Without the guard the failure is a TypeError on `undefined.replace`, which names
    // neither the flag nor the fix.
    expect(() => resolveEndpoint("a-model")).toThrow(/No base URL/);
  });

  test("takes the base URL and key it was given", () => {
    const endpoint = resolveEndpoint("a-model", { baseUrl: "http://host/v1/", apiKey: "k" });
    expect(endpoint.baseUrl).toBe("http://host/v1");
    expect(endpoint.model).toBe("a-model");
    expect(endpoint.apiKey).toBe("k");
  });
});

describe("makeRng and pick", () => {
  test("the same seed gives the same sequence", () => {
    const a = makeRng(42);
    const b = makeRng(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  test("different seeds diverge", () => {
    expect(makeRng(1)()).not.toBe(makeRng(2)());
  });

  test("values stay inside the unit interval", () => {
    const rng = makeRng(7);
    for (let index = 0; index < 1000; index++) {
      const value = rng();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  test("pick returns an element of the list", () => {
    const rng = makeRng(3);
    const items = ["a", "b", "c"];
    for (let index = 0; index < 100; index++) expect(items).toContain(pick(rng, items));
  });
});
