/**
 * What the policy enforces in a session: a project that states no rule is still
 * policed, a file that cannot be read does not leave the session unpoliced, and a
 * file in the removed shape is refused by name.
 *
 * The harness model is untagged, so nothing here passes `zdr`: these assert the
 * rule is in force, not which route is picked.
 */
import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "../shared/testing/session-harness";
import modelPolicy from "./index";
import { policiesPath } from "./policy";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function start(
  options: {
    policies?: unknown;
    broken?: string;
    reason?: "startup" | "reload" | "new" | "resume" | "fork";
    models?: ProviderModelConfig[];
  } = {},
): Promise<Harness> {
  const made = await createHarness({
    extensions: [modelPolicy],
    reason: options.reason,
    models: options.models,
    setup: ({ agentDir, cwd }) => {
      const file = policiesPath(agentDir);
      if (options.broken !== undefined) writeFileSync(file, options.broken);
      else if (options.policies !== undefined) {
        writeFileSync(file, JSON.stringify(options.policies).replaceAll("__CWD__", cwd));
      }
    },
  });
  harness = made;
  return made;
}

const notifications = (session: Harness) => session.ui?.notifications ?? [];
const errors = (session: Harness) => notifications(session).filter((note) => note.type === "error");
const status = (session: Harness) => session.ui?.status("policy");

test("a project with no entry is still policed, and the pill says why", async () => {
  const session = await start();
  expect(status(session)).toBe("off-policy: needs one of zdr/local");
});

test("a policy file that cannot be read still leaves a rule in force", async () => {
  const session = await start({ broken: "{ not json" });
  expect(errors(session).length).toBeGreaterThan(0);
  expect(status(session)).toBe("off-policy: needs one of zdr/local");
});

test("a file in the removed shape is refused, naming the entry", async () => {
  const session = await start({ policies: { policies: { __CWD__: { requireTags: ["zdr"] } } } });
  expect(errors(session).some((note) => note.message.includes("requireTags"))).toBe(true);
});

test("an entry requiring nothing is refused rather than read as unrestricted", async () => {
  const session = await start({ policies: { policies: { __CWD__: { required: [] } } } });
  expect(errors(session).some((note) => note.message.includes("requires nothing"))).toBe(true);
});

test("a resumed session is policed like any other", async () => {
  const session = await start({ reason: "resume" });
  expect(status(session)).toBe("off-policy: needs one of zdr/local");
});

// pi's provider model type carries no extension fields, but registration spreads the
// definition, so a catalogue's per-model facts ride along the way the Opper source's do.
const compliantModel = {
  id: "model-compliant",
  name: "model-compliant",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
  handling: {
    inferenceLocation: "EU",
    trainsOnPrompts: false,
    retainsPrompts: false,
    moderation: "off",
    subprocessors: "none",
    thirdParty: "none",
  },
} as unknown as ProviderModelConfig;

test("a resumed session keeps the model its history restored when another would comply", async () => {
  const session = await start({ models: [compliantModel], reason: "resume" });
  expect(session.session.model?.id).toBe("faux-1");
  expect(session.ui?.notifications.some((note) => note.message.includes("at this session's choice"))).toBe(true);
});

test("a forked session keeps the model its history restored too", async () => {
  const session = await start({ models: [compliantModel], reason: "fork" });
  expect(session.session.model?.id).toBe("faux-1");
  expect(session.ui?.notifications.some((note) => note.message.includes("at this session's choice"))).toBe(true);
});

test("a new session switches like a startup, since nothing is restored", async () => {
  const session = await start({ models: [compliantModel], reason: "new" });
  expect(session.session.model?.id).toBe("model-compliant");
  expect(session.ui?.notifications.some((note) => note.message.includes("Switched from"))).toBe(true);
});

test("a reload keeps the model too, since it is the same session continuing", async () => {
  const session = await start({ models: [compliantModel], reason: "reload" });
  expect(session.session.model?.id).toBe("faux-1");
});

test("a startup session switches to the compliant model instead of keeping its own", async () => {
  const session = await start({ models: [compliantModel], reason: "startup" });
  expect(session.session.model?.id).toBe("model-compliant");
  expect(session.ui?.notifications.some((note) => note.message.includes("Switched from"))).toBe(true);
  // The compliant branch of the pill names what the model earned, not a gap.
  expect(status(session)).toBe("policy eu+zdr");
});

// An untagged second model escapes the baseline, and a compliant one is available, so
// the old revert would switch away from it. Selecting the current model would emit no
// `model_select` at all, which is why this test picks a different one.
const escapingModel = {
  id: "model-escaping",
  name: "model-escaping",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
} as unknown as ProviderModelConfig;

test("a model chosen mid-session is honoured, not reverted", async () => {
  const session = await start({ models: [compliantModel, escapingModel] });
  const chosen = session.modelRegistry.find("faux", "model-escaping");
  expect(chosen).toBeDefined();
  if (!chosen) throw new Error("the harness has no escaping model to select");
  await session.session.setModel(chosen);
  expect(session.session.model?.id).toBe("model-escaping");
  expect(status(session)).toBe("off-policy: needs one of zdr/local");
});

test("an escaping model is reported once, not on every request", async () => {
  const session = await start();
  await session.run("one");
  await session.run("two");
  const escapes = session.ui?.notifications.filter((note) => note.message.includes("escapes this project's policy"));
  expect(escapes).toHaveLength(1);
});
