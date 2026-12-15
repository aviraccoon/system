import { describe, expect, test } from "bun:test";
import type { Route } from "../shared/route-catalog";
import { collectRoutes } from "./command";
import type { RouteSource } from "./sources/types";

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
    tokensPerSecond: 100,
    ...overrides,
  };
}

function source(id: string, routes: Route[] | Error): RouteSource {
  return {
    id,
    title: id,
    routes: async () => {
      if (routes instanceof Error) throw routes;
      return routes;
    },
  };
}

describe("collectRoutes", () => {
  test("merges rows from every source", async () => {
    const collected = await collectRoutes([
      source("a", [route({ source: "a" })]),
      source("b", [route({ source: "b" })]),
    ]);
    expect(collected.routes).toHaveLength(2);
    expect(collected.failures).toEqual([]);
  });

  test("a failing source does not hide the rows from the others", async () => {
    const collected = await collectRoutes([source("dead", new Error("boom")), source("live", [route()])]);
    expect(collected.routes).toHaveLength(1);
    expect(collected.failures).toEqual(["dead: boom"]);
  });

  test("every source failing leaves no rows and names each one", async () => {
    const collected = await collectRoutes([source("one", new Error("down")), source("two", new Error("gone"))]);
    expect(collected.routes).toEqual([]);
    expect(collected.failures).toEqual(["one: down", "two: gone"]);
  });

  test("a refresh asks every source to bypass its cache", async () => {
    const seen: boolean[] = [];
    const recording: RouteSource = {
      id: "rec",
      title: "rec",
      routes: async (options) => {
        seen.push(options?.fresh ?? false);
        return [route()];
      },
    };
    await collectRoutes([recording], { fresh: true });
    await collectRoutes([recording]);
    expect(seen).toEqual([true, false]);
  });

  test("credential, model and log context reach every source", async () => {
    const received: unknown[] = [];
    const recording: RouteSource = {
      id: "rec",
      title: "rec",
      routes: async (options) => {
        received.push({
          current: options?.current,
          key: await options?.apiKey?.("acme"),
          logged: Boolean(options?.log),
        });
        return [route()];
      },
    };
    const log = { info: () => {}, warn: () => {} };
    await collectRoutes([recording], {
      current: { id: "host/model-a", provider: "acme" },
      apiKey: async () => "secret",
      log,
    });
    expect(received).toEqual([{ current: { id: "host/model-a", provider: "acme" }, key: "secret", logged: true }]);
  });
});
