/**
 * The extension's session wiring in a real session: loading reaches no network,
 * the session hooks restore, apply, notice and clear an endpoint pin, and the
 * command applies routes.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionFactory, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
  encodeRoutePinEnv,
  pinEntryData,
  ROUTER_PIN_ENTRY_TYPE,
  ROUTER_PIN_ENV,
  type RoutePin,
} from "../shared/route-pin";
import { createHarness, type Harness, type HarnessAnswers, plain } from "../shared/testing/session-harness";
import routerExtension from "./index";

const gatewayModel = {
  id: "acme/model-a",
  name: "Model A",
  baseUrl: "https://gateway.acme.example/openrouter.ai/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
  compat: { openRouterRouting: { zdr: true } },
} as unknown as ProviderModelConfig;

const plainModel = {
  id: "acme/other",
  name: "Other Model",
  baseUrl: "https://gateway.acme.example/openrouter.ai/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as unknown as ProviderModelConfig;

const pin: RoutePin = { model: gatewayModel.id, endpoint: "acme/fp8/priority" };

const catalogueItem = {
  id: "acme/model-a",
  name: "Model A",
  type: "llm",
  model: "model-a",
  context_window: 1000,
  pricing: { billing_unit: "per_mtok", input: [0.2], output: [0.6] },
  provider: { slug: "acme", display_name: "Acme", owner_country: "DE" },
  compliance: {
    inference_location: "EU",
    training: "no",
    logging: "none",
    moderation: "none",
    third_party_access: false,
    zdr: { subprocessors: false },
  },
};

const realFetch = globalThis.fetch;
let harness: Harness | undefined;
let cacheDir = "";

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  globalThis.fetch = realFetch;
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  cacheDir = "";
  delete process.env.OR_CATALOG_CACHE_DIR;
  delete process.env[ROUTER_PIN_ENV];
});

function setupCache(): void {
  cacheDir = mkdtempSync(join(tmpdir(), "router-harness-"));
  process.env.OR_CATALOG_CACHE_DIR = cacheDir;
}

function stubFetch(options: { catalogueItem?: unknown; providersStatus?: number } = {}): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v3/compat/models") return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (path === "/v3/models") {
      return new Response(
        JSON.stringify({ models: options.catalogueItem ? [options.catalogueItem] : [], has_more: false }),
        { status: 200 },
      );
    }
    if (path === "/api/v1/providers") {
      if (options.providersStatus !== undefined && options.providersStatus !== 200) {
        return new Response("no", { status: options.providersStatus });
      }
      return new Response(JSON.stringify({ data: [{ name: "Acme", slug: "acme" }] }), { status: 200 });
    }
    return new Response("no", { status: 500 });
  }) as unknown as typeof fetch;
}

interface StartOptions {
  ui?: false | HarnessAnswers;
  responses?: Array<string | { error: string }>;
  extensions?: ExtensionFactory[];
}

async function start(options: StartOptions = {}): Promise<Harness> {
  harness = await createHarness({
    extensions: [routerExtension, ...(options.extensions ?? [])],
    models: [gatewayModel, plainModel],
    reason: "resume",
    ui: options.ui,
    responses: options.responses,
  });
  return harness;
}

async function selectGatewayModel(session: Harness): Promise<void> {
  const model = session.modelRegistry.find("faux", gatewayModel.id);
  if (!model) throw new Error("the harness has no gateway model");
  await session.session.setModel(model);
}

async function seedPin(session: Harness, next: RoutePin): Promise<void> {
  await selectGatewayModel(session);
  session.session.sessionManager.appendCustomEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(next));
  await session.session.reload();
}

const pinEntries = (session: Harness) =>
  session.session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === ROUTER_PIN_ENTRY_TYPE) as Array<{
    customType: string;
    data?: unknown;
  }>;

test("the extension factory registers its provider without fetching", () => {
  const calls: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    calls.push(String(input));
    throw new Error("network access at load");
  }) as unknown as typeof fetch;

  let registered = 0;
  const fake = {
    registerProvider: () => {
      registered++;
    },
    registerCommand: () => {},
    on: () => () => {},
  } as unknown as ExtensionAPI;
  routerExtension(fake);

  expect(registered).toBe(1);
  expect(calls).toEqual([]);
});

test("a branch pin is restored, applied to requests, noticed on refusal and reflected in the footer", async () => {
  const session = await start({ responses: ["ok", { error: "No endpoints found matching your data policy" }] });
  await seedPin(session, pin);
  expect(plain(session.ui?.status("router-pin"))).toBe("pin acme/fp8/priority");

  await session.run("hello");
  expect(session.payloads).toHaveLength(1);
  expect(session.payloads[0]).toMatchObject({
    provider: {
      only: [pin.endpoint],
      allow_fallbacks: false,
      require_parameters: true,
    },
  });

  let failed = false;
  try {
    await session.run("fail");
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  const refusal = session.ui?.notifications.find((note) => note.message.includes("OpenRouter rejected"));
  expect(refusal?.message.startsWith("router: OpenRouter rejected the pinned endpoint")).toBe(true);
  expect(refusal?.message).not.toContain("router: router:");
  expect(refusal?.message.toLowerCase()).toContain("clear the pin");
  expect(refusal?.message).toContain("picker in /router");

  const other = session.modelRegistry.find("faux", plainModel.id);
  if (!other) throw new Error("the harness has no plain model");
  await session.session.setModel(other);
  expect(session.ui?.status("router-pin")).toBeUndefined();
  const back = session.modelRegistry.find("faux", gatewayModel.id);
  if (!back) throw new Error("the harness has no gateway model");
  await session.session.setModel(back);
  expect(plain(session.ui?.status("router-pin"))).toBe("pin acme/fp8/priority");
});

test("a clear entry in the branch beats an earlier pin and the env pin on reload", async () => {
  process.env[ROUTER_PIN_ENV] = encodeRoutePinEnv(pin);
  const session = await start();
  await selectGatewayModel(session);
  session.session.sessionManager.appendCustomEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(pin));
  session.session.sessionManager.appendCustomEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(undefined));
  await session.session.reload();
  expect(session.ui?.status("router-pin")).toBeUndefined();

  await session.run("hello");
  expect(session.payloads[0]).not.toMatchObject({ provider: { only: [pin.endpoint] } });
});

test("a pin in the child environment applies when the branch has none, and the branch wins on reload", async () => {
  process.env[ROUTER_PIN_ENV] = encodeRoutePinEnv(pin);
  const session = await start();
  await selectGatewayModel(session);
  expect(plain(session.ui?.status("router-pin"))).toBe("pin acme/fp8/priority");
  await session.run("hello");
  expect(session.payloads[0]).toMatchObject({
    provider: { only: [pin.endpoint], allow_fallbacks: false, require_parameters: true },
  });

  const branchPin = { model: gatewayModel.id, endpoint: "beta/fp8" };
  session.session.sessionManager.appendCustomEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(branchPin));
  await session.session.reload();
  expect(plain(session.ui?.status("router-pin"))).toBe("pin beta/fp8");
  await session.run("again");
  expect(session.payloads[1]).toMatchObject({ provider: { only: ["beta/fp8"] } });
});

test("catalog warnings reach the command notifications", async () => {
  setupCache();
  stubFetch({ providersStatus: 500 });
  const session = await start();
  await session.session.prompt("/router");
  expect(
    session.ui?.notifications.some(
      (note) => note.type === "warning" && note.message.includes("/providers failed (HTTP 500)"),
    ),
  ).toBe(true);
  expect(session.ui?.notifications.some((note) => note.message === "router: no routes")).toBe(true);
});

test("catalog warnings and no-route notices reach stderr outside the TUI", async () => {
  setupCache();
  stubFetch({ providersStatus: 500 });
  const session = await start({ ui: false });
  const writes: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await session.session.prompt("/router");
  } finally {
    process.stderr.write = original;
  }
  const stderr = writes.join("");
  expect(stderr).toContain("router: /providers failed (HTTP 500)");
  expect(stderr).toContain("router: no routes");
});

test("a data-policy refusal reaches stderr outside the TUI", async () => {
  setupCache();
  const session = await start({ ui: false, responses: [{ error: "No endpoints found matching your data policy" }] });
  const model = session.modelRegistry.find("faux", gatewayModel.id);
  if (!model) throw new Error("the harness has no gateway model");
  await session.session.setModel(model);
  session.session.sessionManager.appendCustomEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(pin));
  await session.session.reload();
  const writes: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await session.session.prompt("fail").catch(() => {});
  } finally {
    process.stderr.write = original;
  }
  expect(writes.join("")).toContain("OpenRouter rejected the pinned endpoint acme/fp8/priority");
});

test("non-TUI /router prints the stored endpoint tag, not the model label", async () => {
  setupCache();
  stubFetch();
  const session = await start({ ui: false });
  const model = session.modelRegistry.find("faux", gatewayModel.id);
  if (!model) throw new Error("the harness has no gateway model");
  await session.session.setModel(model);
  session.session.sessionManager.appendCustomEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(pin));
  await session.session.reload();
  const writes: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await session.session.prompt("/router");
  } finally {
    process.stderr.write = original;
  }
  const pinLine = writes
    .join("")
    .split("\n")
    .find((line) => line.includes("router: pin "));
  expect(pinLine).toBe("router: pin acme/fp8/priority stored; clear it from the picker in /router");
});

test("the clear-pin action in the router command records the clear", async () => {
  setupCache();
  stubFetch();
  const session = await start({
    ui: { custom: [{ label: "clear pin", action: "clear-pin" }] },
  });
  await seedPin(session, pin);
  expect(plain(session.ui?.status("router-pin"))).toBe("pin acme/fp8/priority");

  await session.session.prompt("/router");
  expect(session.ui?.notifications.some((note) => note.message === "router: pin cleared")).toBe(true);
  expect(session.ui?.status("router-pin")).toBeUndefined();
  expect(pinEntries(session).at(-1)?.data).toEqual({ pin: null });
});

test("choosing a model route switches the session model without recording a pin", async () => {
  setupCache();
  stubFetch({ catalogueItem });
  const route = {
    id: plainModel.id,
    model: "other",
    source: "faux",
    provider: "Acme",
    inputPerM: 0.2,
    outputPerM: 0.6,
  };
  const session = await start({ ui: { custom: [{ label: "row", route }] } });

  await session.session.prompt("/router");
  expect(session.session.model?.id).toBe(plainModel.id);
  expect(session.ui?.notifications.some((note) => note.message === `router: ${plainModel.id}`)).toBe(true);
  expect(pinEntries(session)).toEqual([]);
});

test("choosing an endpoint route pins it and names the endpoint", async () => {
  setupCache();
  stubFetch({ catalogueItem });
  const route = {
    id: gatewayModel.id,
    model: "model-a",
    source: "openrouter",
    provider: "Acme",
    inputPerM: 0.1,
    outputPerM: 0.2,
    pin: "acme/fp8/priority",
    zdrEligible: true,
  };
  const session = await start({ ui: { custom: [{ label: "row", route }] } });
  await selectGatewayModel(session);

  await session.session.prompt("/router");
  expect(plain(session.ui?.status("router-pin"))).toBe("pin acme/fp8/priority");
  expect(
    session.ui?.notifications.some(
      (note) => note.message === "router: openrouter/acme/model-a pinned acme/fp8/priority",
    ),
  ).toBe(true);
  expect(pinEntries(session).at(-1)?.data).toEqual(pinEntryData(pin));
});

test("a pinned route with no registered model names source, model and endpoint", async () => {
  setupCache();
  stubFetch({ catalogueItem });
  const route = {
    id: "missing",
    model: "missing",
    source: "acme",
    provider: "Acme",
    inputPerM: 0.1,
    outputPerM: 0.2,
    pin: "acme/fp8/priority",
    zdrEligible: true,
  };
  const session = await start({ ui: { custom: [{ label: "row", route }] } });
  await session.session.prompt("/router");
  const warning = session.ui?.notifications.find(
    (note) => note.type === "warning" && note.message.includes("not a registered model"),
  );
  expect(warning?.message).toBe(
    "router: acme/missing pinned acme/fp8/priority is not a registered model yet; /reload once the catalogue loads",
  );
});

test("a pinned route whose provider cannot be selected warns with source, model and endpoint", async () => {
  setupCache();
  stubFetch({ catalogueItem });
  const unauthed: ExtensionFactory = (pi) => {
    pi.registerProvider("acme", {
      baseUrl: "https://api.acme.example/v1",
      api: "openai-completions",
      models: [
        {
          id: "unauthed",
          name: "Unauthed",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
    });
  };
  const route = {
    id: "unauthed",
    model: "unauthed",
    source: "acme",
    provider: "Acme",
    inputPerM: 0.1,
    outputPerM: 0.2,
    pin: "acme/fp8/priority",
    zdrEligible: true,
  };
  const session = await start({ ui: { custom: [{ label: "row", route }] }, extensions: [unauthed] });
  await session.session.prompt("/router");
  expect(
    session.ui?.notifications.some(
      (note) =>
        note.type === "warning" &&
        note.message === "router: could not switch to acme/unauthed pinned acme/fp8/priority",
    ),
  ).toBe(true);
});

test("an endpoint pin that switches the model names the model too", async () => {
  setupCache();
  stubFetch({ catalogueItem });
  const route = {
    id: gatewayModel.id,
    model: "model-a",
    source: "openrouter",
    provider: "Acme",
    inputPerM: 0.1,
    outputPerM: 0.2,
    pin: "acme/fp8/priority",
    zdrEligible: true,
  };
  const session = await start({ ui: { custom: [{ label: "row", route }] } });
  const other = session.modelRegistry.find("faux", plainModel.id);
  if (!other) throw new Error("the harness has no plain model");
  await session.session.setModel(other);

  await session.session.prompt("/router");
  expect(session.session.model?.id).toBe(gatewayModel.id);
  expect(
    session.ui?.notifications.some(
      (note) => note.message === "router: openrouter/acme/model-a pinned acme/fp8/priority",
    ),
  ).toBe(true);
});

test("an endpoint refused by the model's zdr assertion warns and records no pin", async () => {
  setupCache();
  stubFetch({ catalogueItem });
  const route = {
    id: gatewayModel.id,
    model: "model-a",
    source: "faux",
    provider: "Acme",
    inputPerM: 0.1,
    outputPerM: 0.2,
    pin: "acme/fp8/priority",
    zdrEligible: false,
  };
  const session = await start({ ui: { custom: [{ label: "row", route }] } });
  await selectGatewayModel(session);

  await session.session.prompt("/router");
  expect(session.ui?.status("router-pin")).toBeUndefined();
  expect(pinEntries(session)).toEqual([]);
  const warning = session.ui?.notifications.find((note) => note.message.includes("is not ZDR-eligible"));
  expect(warning?.type).toBe("warning");
  expect(warning?.message).toBe(
    "router: faux/acme/model-a pinned acme/fp8/priority is not ZDR-eligible and acme/model-a asserts zdr, so every request would fail with 404; policy: https://openrouter.ai/settings/privacy",
  );
});
