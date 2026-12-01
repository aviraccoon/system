/**
 * Loading the extension must not reach the network: provider registration hands
 * pi a `refreshModels` callback, and the fetch happens when the registry asks,
 * not at load. A session that starts with no network must still start.
 */
import { afterEach, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import routerExtension from "./index";

interface RegisteredProvider {
  refreshModels?: () => Promise<unknown>;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("loading registers its provider without fetching", () => {
  const calls: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    calls.push(String(input));
    throw new Error("network access at load");
  }) as unknown as typeof fetch;

  const registered: Array<{ id: string; config: RegisteredProvider }> = [];
  const fake = {
    registerProvider: (id: string, config: RegisteredProvider) => registered.push({ id, config }),
    registerCommand: () => {},
    on: () => () => {},
  } as unknown as ExtensionAPI;

  routerExtension(fake);

  expect(registered.map((provider) => provider.id)).toContain("opper");
  expect(typeof registered[0].config.refreshModels).toBe("function");
  expect(calls).toEqual([]);
});
