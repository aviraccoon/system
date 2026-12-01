import { describe, expect, test } from "bun:test";
import type { Route } from "../shared/route-catalog";
import { buildRows, DEFAULT_VIEW, nextScope, nextSort, scopeLabel, viewAfterKey, viewTitle } from "./dialog";
import { ROUTER_SHORTCUTS } from "./shortcuts";
import type { RouteSource } from "./sources/types";

function route(overrides: Partial<Route> = {}): Route {
  return {
    id: "host/model-a",
    model: "model-a",
    source: "a",
    provider: "Host",
    country: "DE",
    quant: "fp8",
    subprocessors: "none",
    inputPerM: 0.2,
    outputPerM: 0.6,
    cacheReadPerM: 0.005,
    tokensPerSecond: 100,
    ...overrides,
  };
}

const source: RouteSource = { id: "a", title: "Source A", routes: async () => [] };
const sources = [source, { ...source, id: "b", title: "Source B" }];
const shares = { uncached: 0.1, cached: 0.85, output: 0.05 };

describe("toggles", () => {
  test("sort cycles score, price, speed and back", () => {
    expect(nextSort("score")).toBe("price");
    expect(nextSort("price")).toBe("speed");
    expect(nextSort("speed")).toBe("score");
  });

  test("scope wraps over every source, including all", () => {
    expect(nextScope(0, 3)).toBe(1);
    expect(nextScope(2, 3)).toBe(0);
    expect(scopeLabel(0, sources)).toBe("all sources");
    expect(scopeLabel(2, sources)).toBe("Source B");
  });
});

describe("buildRows", () => {
  test("standard tier only by default, every tier when toggled", () => {
    const routes = [route({ id: "standard" }), route({ id: "flex", tier: "flex" })];
    expect(buildRows(routes, DEFAULT_VIEW, sources, shares)).toHaveLength(1);
    expect(buildRows(routes, { ...DEFAULT_VIEW, allTiers: true }, sources, shares)).toHaveLength(2);
  });

  test("scope keeps one source", () => {
    const routes = [route({ id: "one", source: "a" }), route({ id: "two", source: "b" })];
    const rows = buildRows(routes, { ...DEFAULT_VIEW, scope: 2 }, sources, shares);
    expect(rows.map((row) => row.route.id)).toEqual(["two"]);
  });

  test("price order uses the mix, so a cheap cache tier wins", () => {
    const routes = [
      route({ id: "cheap-output", inputPerM: 0.3, outputPerM: 0.5, cacheReadPerM: undefined }),
      route({ id: "cheap-cache", inputPerM: 0.2, outputPerM: 0.6, cacheReadPerM: 0.005 }),
    ];
    const rows = buildRows(routes, { ...DEFAULT_VIEW, sort: "price" }, sources, shares);
    expect(rows[0].route.id).toBe("cheap-cache");
  });

  test("speed order puts a measured route above an unmeasured one", () => {
    const routes = [route({ id: "unmeasured", tokensPerSecond: undefined }), route({ id: "measured" })];
    const rows = buildRows(routes, { ...DEFAULT_VIEW, sort: "speed" }, sources, shares);
    expect(rows[0].route.id).toBe("measured");
  });

  test("the filter narrows on id, provider and checkpoint, case-insensitively", () => {
    const routes = [
      route({ id: "alpha/model-a", provider: "Alpha", model: "model-a" }),
      route({ id: "beta/model-b", provider: "Beta", model: "model-b" }),
    ];
    const filtered = buildRows(routes, { ...DEFAULT_VIEW, filter: "BETA" }, sources, shares);
    expect(filtered.map((row) => row.route.id)).toEqual(["beta/model-b"]);
    const byModel = buildRows(routes, { ...DEFAULT_VIEW, filter: "model-a" }, sources, shares);
    expect(byModel.map((row) => row.route.id)).toEqual(["alpha/model-a"]);
  });

  test("the score order shows the score on each row", () => {
    const rows = buildRows([route()], DEFAULT_VIEW, sources, shares);
    expect(rows[0].label).toMatch(/^\d\.\d\d {2}/);
  });
});

describe("viewTitle", () => {
  test("names the count and every toggle", () => {
    const title = viewTitle(DEFAULT_VIEW, sources, 3);
    expect(title).toContain("3 routes");
    expect(title).toContain("sort score");
    expect(title).toContain("all sources");
    expect(title).toContain("standard tier");
  });

  test("one route is singular", () => {
    expect(viewTitle({ ...DEFAULT_VIEW, filter: "x" }, sources, 1)).toContain("1 route ·");
  });
});

describe("viewAfterKey", () => {
  test("typing and backspace edit the filter", () => {
    const typed = viewAfterKey(DEFAULT_VIEW, { kind: "text", char: "x" }, 3);
    expect(typed.filter).toBe("x");
    expect(viewAfterKey(typed, { kind: "backspace" }, 3).filter).toBe("");
  });

  test("escape clears the filter before anything else", () => {
    expect(viewAfterKey({ ...DEFAULT_VIEW, filter: "x" }, { kind: "escape" }, 3).filter).toBe("");
  });

  test("the chords change exactly one toggle", () => {
    expect(viewAfterKey(DEFAULT_VIEW, { kind: "chord", id: ROUTER_SHORTCUTS.sort }, 3).sort).toBe("price");
    expect(viewAfterKey(DEFAULT_VIEW, { kind: "chord", id: ROUTER_SHORTCUTS.scope }, 3).scope).toBe(1);
    expect(viewAfterKey(DEFAULT_VIEW, { kind: "chord", id: ROUTER_SHORTCUTS.tiers }, 3).allTiers).toBe(true);
  });

  test("a chord the view does not own leaves it alone", () => {
    expect(viewAfterKey(DEFAULT_VIEW, { kind: "chord", id: ROUTER_SHORTCUTS.refresh }, 3)).toEqual(DEFAULT_VIEW);
  });

  test("the scope wraps over every source plus all sources", () => {
    expect(viewAfterKey({ ...DEFAULT_VIEW, scope: 2 }, { kind: "chord", id: ROUTER_SHORTCUTS.scope }, 3).scope).toBe(0);
  });
});
