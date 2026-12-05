import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeGap, type ModelHandling } from "../shared/model-tags";
import {
  applyEditor,
  BASELINE_POLICY,
  DEFAULT_TAGS,
  editorTags,
  escapeReason,
  expandPattern,
  findCompliantFromList,
  getAvailableTags,
  getModelTags,
  isBaselinePolicy,
  loadForEditing,
  loadPolicies,
  loadProviderTags,
  type ModelLike,
  modelComplies,
  modeOf,
  type PolicyConfig,
  policiesPath,
  readEnabledModels,
  resolvePolicy,
  ruleFromModes,
  type TagMode,
  writePolicies,
} from "./policy";

// ── Helpers ──────────────────────────────────────────────────────────────────

function model(provider: string, id: string): ModelLike {
  return { provider, id };
}

// ── Baseline ─────────────────────────────────────────────────────────────────

describe("resolvePolicy", () => {
  const stated = { "/somewhere": { required: ["eu"] } };

  test("a project with no entry gets the baseline, which admits zdr or local", () => {
    expect(resolvePolicy({}, "/anywhere")).toEqual(BASELINE_POLICY);
    expect(resolvePolicy({}, "/anywhere").anyOf).toEqual(["zdr", "local"]);
    expect(isBaselinePolicy({}, "/anywhere")).toBe(true);
  });

  test("a model running on this machine satisfies the baseline", () => {
    const local = new Map([["localbox", ["local"]]]);
    expect(modelComplies(model("localbox", "x"), BASELINE_POLICY, local)).toBe(true);
  });

  test("a clean catalogue model satisfies the baseline", () => {
    const clean: ModelLike = {
      provider: "eugw",
      id: "x",
      handling: {
        inferenceLocation: "US",
        trainsOnPrompts: false,
        retainsPrompts: false,
        moderation: "off",
        subprocessors: "none",
        thirdParty: "none",
      },
    };
    expect(modelComplies(clean, BASELINE_POLICY, new Map())).toBe(true);
  });

  test("a project's own entry replaces the baseline, including a looser one", () => {
    expect(resolvePolicy(stated, "/somewhere")).toEqual({ required: ["eu"] });
    expect(isBaselinePolicy(stated, "/somewhere")).toBe(false);
  });

  test("the baseline rejects a model that only claims to be cloud", () => {
    const tags = new Map([["gateway", ["cloud"]]]);
    expect(modelComplies(model("gateway", "x"), BASELINE_POLICY, tags)).toBe(false);
  });
});

describe("escapeReason", () => {
  const retaining: ModelHandling = {
    trainsOnPrompts: false,
    retainsPrompts: true,
    moderation: "off",
    subprocessors: "none",
    thirdParty: "none",
  };
  const cloudOnly = new Map([["gateway", ["cloud"]]]);
  const rule = (over: Partial<PolicyConfig>): PolicyConfig => ({ required: [], ...over });

  test("a model with no handling record is described by its gap alone", () => {
    expect(escapeReason({ provider: "gateway", id: "x" }, BASELINE_POLICY, cloudOnly)).toBe("needs one of zdr/local");
  });

  test("under the baseline, the handling fact behind the gap is named", () => {
    const reason = escapeReason({ provider: "gateway", id: "x", handling: retaining }, BASELINE_POLICY, cloudOnly);
    expect(reason).toContain("prompts may be kept after the request");
  });

  test("a rule that does not want zdr reports the gap alone even with handling", () => {
    const euOnly = rule({ required: ["eu"] });
    expect(escapeReason({ provider: "gateway", id: "x", handling: retaining }, euOnly, cloudOnly)).toBe(
      describeGap(["cloud"], euOnly),
    );
  });

  test("a model that already holds zdr gets only the location gap", () => {
    const clean: ModelHandling = { ...retaining, retainsPrompts: false };
    const vault = rule({ required: ["zdr"], anyOf: ["eu", "local"] });
    const tags = new Map([["eugw", ["cloud"]]]);
    expect(escapeReason({ provider: "eugw", id: "x", handling: clean }, vault, tags)).toBe(describeGap(["zdr"], vault));
  });
});

describe("ruleFromModes", () => {
  test("turns the editor's three states into a rule", () => {
    const modes = new Map<string, TagMode>([
      ["zdr", "required"],
      ["eu", "allowed"],
      ["local", "allowed"],
      ["cloud", "off"],
    ]);
    expect(ruleFromModes(modes)).toEqual({ required: ["zdr"], anyOf: ["eu", "local"] });
  });

  test("emits nothing for a tag switched off", () => {
    expect(ruleFromModes(new Map([["cloud", "off"]]))).toEqual({ required: [], anyOf: [] });
  });

  test("reads a rule back into its modes", () => {
    const rule = { required: ["zdr"], anyOf: ["eu"] };
    expect(modeOf("zdr", rule)).toBe("required");
    expect(modeOf("eu", rule)).toBe("allowed");
    expect(modeOf("cloud", rule)).toBe("off");
  });
});

describe("applyEditor", () => {
  const cwd = "/somewhere";
  const stated = { [cwd]: { required: ["eu"], comment: "kept" } };

  test("cancel leaves the file untouched and the rule unchanged", () => {
    const out = applyEditor(stated, cwd, null);
    expect(out.changed).toBe(false);
    expect(out.policies).toEqual(stated);
    expect(out.policy).toEqual({ required: ["eu"], comment: "kept" });
  });

  test("saving writes the rule and keeps the comment", () => {
    const out = applyEditor(stated, cwd, { required: ["zdr"], anyOf: ["eu", "local"] });
    expect(out.changed).toBe(true);
    expect(out.removed).toBe(false);
    expect(out.policies[cwd]).toEqual({ required: ["zdr"], anyOf: ["eu", "local"], comment: "kept" });
    expect(out.policy).toBe(out.policies[cwd]);
  });

  test("an empty anyOf is not written", () => {
    const out = applyEditor({}, cwd, { required: ["eu"], anyOf: [] });
    expect(out.policies[cwd]).toEqual({ required: ["eu"], comment: undefined });
    expect("anyOf" in out.policies[cwd]).toBe(false);
  });

  test("removal drops the entry and falls back to the baseline", () => {
    const out = applyEditor(stated, cwd, "none");
    expect(out.removed).toBe(true);
    expect(out.changed).toBe(true);
    expect(out.policies[cwd]).toBeUndefined();
    expect(out.policy).toEqual(BASELINE_POLICY);
  });

  test("removal on a project with no entry changes nothing", () => {
    const out = applyEditor({}, cwd, "none");
    expect(out.changed).toBe(false);
    expect(out.removed).toBe(false);
    expect(out.policy).toEqual(BASELINE_POLICY);
  });
});

describe("loadForEditing", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "model-policy-edit-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("a readable file comes back as policies", () => {
    writeFileSync(policiesPath(tmpDir), JSON.stringify({ policies: { "/p": { required: ["zdr"] } } }));
    const loaded = loadForEditing(tmpDir);
    expect("error" in loaded).toBe(false);
    if ("error" in loaded) return;
    expect(loaded.policies["/p"]).toEqual({ required: ["zdr"] });
  });

  test("an unreadable file comes back as an error, never as empty policies", () => {
    writeFileSync(policiesPath(tmpDir), "{ not json");
    const loaded = loadForEditing(tmpDir);
    expect("error" in loaded).toBe(true);
    expect("policies" in loaded).toBe(false);
  });
});

describe("editorTags", () => {
  test("offers provider tags, the vocabulary and the project's own tags", () => {
    const tags = new Map([["gateway", ["cloud"]]]);
    const listed = editorTags(tags, ["zdr"], { required: ["custom-tag"] });
    expect(listed).toContain("cloud");
    expect(listed).toContain("zdr");
    expect(listed).toContain("custom-tag");
  });

  test("a project tag outside the vocabulary is still listed, so saving keeps it", () => {
    const listed = editorTags(new Map(), [], { required: [], anyOf: ["unlisted"] });
    expect(listed).toContain("unlisted");
  });
});

// ── getModelTags ─────────────────────────────────────────────────────────────

describe("getModelTags", () => {
  test("returns provider tags when known", () => {
    const tags = new Map([["localbox", ["local"]]]);
    expect(getModelTags(model("localbox", "alpha"), tags)).toEqual(["local"]);
  });

  test("returns DEFAULT_TAGS for unknown provider", () => {
    const tags = new Map<string, string[]>();
    expect(getModelTags(model("unknown", "model"), tags)).toEqual(DEFAULT_TAGS);
  });

  test("returns multiple tags", () => {
    const tags = new Map([["gateway", ["zdr", "cloud"]]]);
    expect(getModelTags(model("gateway", "x"), tags)).toEqual(["zdr", "cloud"]);
  });
});

// ── modelComplies ────────────────────────────────────────────────────────────

describe("modelComplies", () => {
  const tags = new Map([
    ["localbox", ["local"]],
    ["gateway", ["zdr", "cloud"]],
    ["cloudapi", ["cloud"]],
  ]);

  test("complies when the model holds the required tag", () => {
    const policy = { required: ["local"] };
    expect(modelComplies(model("localbox", "alpha"), policy, tags)).toBe(true);
  });

  test("complies when the model holds a required alternative", () => {
    const policy = { required: ["zdr"], anyOf: ["eu", "local"] };
    const euZdr = new Map([["eugw", ["zdr", "eu"]]]);
    expect(modelComplies(model("eugw", "gamma"), policy, euZdr)).toBe(true);
  });

  test("a zdr model outside every accepted location is rejected", () => {
    const policy = { required: ["zdr"], anyOf: ["eu", "local"] };
    expect(modelComplies(model("gateway", "gamma"), policy, tags)).toBe(false);
  });

  test("does not comply when no required tag is present", () => {
    const policy = { required: ["zdr"] };
    expect(modelComplies(model("cloudapi", "beta"), policy, tags)).toBe(false);
  });

  test("does not comply when required holds but anyOf matches nothing", () => {
    const policy = { required: ["zdr"], anyOf: ["local"] };
    expect(modelComplies(model("gateway", "gamma"), policy, tags)).toBe(false);
  });

  test("an empty rule accepts anything", () => {
    const policy = { required: [] as string[] };
    expect(modelComplies(model("localbox", "alpha"), policy, tags)).toBe(true);
  });

  test("a single required tag narrows", () => {
    const policy = { required: ["cloud"] };
    expect(modelComplies(model("cloudapi", "beta"), policy, tags)).toBe(true);
    expect(modelComplies(model("localbox", "alpha"), policy, tags)).toBe(false);
  });

  test("derived tags win over the provider's tag list", () => {
    const derived: ModelLike = {
      provider: "eugw",
      id: "x",
      handling: {
        inferenceLocation: "EU",
        trainsOnPrompts: false,
        retainsPrompts: false,
        moderation: "off",
        subprocessors: "none",
        thirdParty: "none",
      },
    };
    expect(modelComplies(derived, { required: ["zdr", "eu"] }, new Map([["eugw", ["cloud"]]]))).toBe(true);
  });
});

// ── findCompliantFromList ────────────────────────────────────────────────────

describe("findCompliantFromList", () => {
  const tags = new Map([
    ["localbox", ["local"]],
    ["gateway", ["zdr", "cloud"]],
    ["cloudapi", ["cloud"]],
  ]);
  const policy = { required: ["local"] };

  test("returns first compliant model", () => {
    const models = [model("cloudapi", "beta"), model("localbox", "alpha"), model("gateway", "gamma")];
    expect(findCompliantFromList(models, policy, tags)).toEqual(model("localbox", "alpha"));
  });

  test("returns undefined when no models comply", () => {
    const models = [model("cloudapi", "beta"), model("cloudapi", "beta-2")];
    expect(findCompliantFromList(models, policy, tags)).toBeUndefined();
  });

  test("returns undefined for empty list", () => {
    expect(findCompliantFromList([], policy, tags)).toBeUndefined();
  });
});

// ── expandPattern ────────────────────────────────────────────────────────────

describe("expandPattern", () => {
  const available = [
    model("localbox", "alpha"),
    model("localbox", "delta"),
    model("gateway", "gamma"),
    model("cloudapi", "beta"),
  ];

  test("exact match", () => {
    expect(expandPattern("localbox/alpha", available)).toEqual([model("localbox", "alpha")]);
  });

  test("wildcard match returns all models for provider", () => {
    expect(expandPattern("localbox/*", available)).toEqual([model("localbox", "alpha"), model("localbox", "delta")]);
  });

  test("no match returns empty", () => {
    expect(expandPattern("localbox/nonexistent", available)).toEqual([]);
  });

  test("provider not found returns empty", () => {
    expect(expandPattern("missing/*", available)).toEqual([]);
  });

  test("malformed pattern (no slash) returns empty", () => {
    expect(expandPattern("badpattern", available)).toEqual([]);
  });

  test("model id with slash matches correctly", () => {
    const models = [model("gateway", "acme/model-a")];
    expect(expandPattern("gateway/acme/model-a", models)).toEqual([model("gateway", "acme/model-a")]);
  });
});

// ── File-based config loading ────────────────────────────────────────────────

describe("loadProviderTags", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "model-policy-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("loads tags from models.json", () => {
    writeFileSync(
      join(tmpDir, "models.json"),
      JSON.stringify({
        providers: {
          localbox: { tags: ["local"], models: [] },
          gateway: { tags: ["zdr", "cloud"], models: [] },
        },
      }),
    );
    const tags = loadProviderTags(tmpDir);
    expect(tags.get("localbox")).toEqual(["local"]);
    expect(tags.get("gateway")).toEqual(["zdr", "cloud"]);
  });

  test("defaults to DEFAULT_TAGS when tags field missing", () => {
    writeFileSync(
      join(tmpDir, "models.json"),
      JSON.stringify({
        providers: {
          cloudapi: { models: [] },
        },
      }),
    );
    const tags = loadProviderTags(tmpDir);
    expect(tags.get("cloudapi")).toEqual(DEFAULT_TAGS);
  });

  test("returns empty map when models.json missing", () => {
    const tags = loadProviderTags(tmpDir);
    expect(tags.size).toBe(0);
  });

  test("returns empty map on parse error", () => {
    writeFileSync(join(tmpDir, "models.json"), "not json");
    const tags = loadProviderTags(tmpDir);
    expect(tags.size).toBe(0);
  });
});

describe("loadPolicies", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "model-policy-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("loads policies from model-policies.json", () => {
    writeFileSync(
      join(tmpDir, "model-policies.json"),
      JSON.stringify({
        policies: {
          "/some/project": { required: ["zdr"], anyOf: ["eu", "local"], comment: "test" },
        },
      }),
    );
    const policies = loadPolicies(tmpDir);
    expect(policies["/some/project"]).toEqual({
      required: ["zdr"],
      anyOf: ["eu", "local"],
      comment: "test",
    });
  });

  test("returns empty when file missing", () => {
    expect(loadPolicies(tmpDir)).toEqual({});
  });

  test("throws on unparseable json rather than reading as no policy", () => {
    writeFileSync(join(tmpDir, "model-policies.json"), "bad");
    expect(() => loadPolicies(tmpDir)).toThrow(/not valid JSON/);
    expect(() => loadPolicies(tmpDir)).toThrow(policiesPath(tmpDir));
  });

  test("throws naming the project that still uses requireTags", () => {
    writeFileSync(
      join(tmpDir, "model-policies.json"),
      JSON.stringify({ policies: { "/old/project": { requireTags: ["local", "zdr"] } } }),
    );
    expect(() => loadPolicies(tmpDir)).toThrow(/\/old\/project still uses `requireTags`/);
    expect(() => loadPolicies(tmpDir)).toThrow(`File: ${policiesPath(tmpDir)}`);
  });

  test("throws naming a policy with no required array", () => {
    writeFileSync(
      join(tmpDir, "model-policies.json"),
      JSON.stringify({ policies: { "/half/written": { anyOf: ["eu"] } } }),
    );
    expect(() => loadPolicies(tmpDir)).toThrow(/\/half\/written has no `required` array/);
  });

  test("throws on a non-array anyOf", () => {
    writeFileSync(
      join(tmpDir, "model-policies.json"),
      JSON.stringify({ policies: { "/bad/anyof": { required: ["zdr"], anyOf: "eu" } } }),
    );
    expect(() => loadPolicies(tmpDir)).toThrow(/\/bad\/anyof has a non-array `anyOf`/);
  });

  test("throws on a file whose root is not an object", () => {
    writeFileSync(join(tmpDir, "model-policies.json"), "null");
    expect(() => loadPolicies(tmpDir)).toThrow(/must hold an object with a `policies` map/);
    expect(() => loadPolicies(tmpDir)).toThrow(policiesPath(tmpDir));
  });

  test("throws on a policies value that is not a map", () => {
    writeFileSync(join(tmpDir, "model-policies.json"), JSON.stringify({ policies: "zdr" }));
    expect(() => loadPolicies(tmpDir)).toThrow(/needs a `policies` map/);
  });

  for (const [label, entry] of [
    ["null", null],
    ["a string", "zdr"],
    ["an array", []],
  ] as const) {
    test(`throws on an entry that is ${label}`, () => {
      writeFileSync(join(tmpDir, "model-policies.json"), JSON.stringify({ policies: { "/bad": entry } }));
      expect(() => loadPolicies(tmpDir)).toThrow(/\/bad is not an object/);
    });
  }
});

describe("readEnabledModels", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "model-policy-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("reads enabledModels from settings.json", () => {
    writeFileSync(join(tmpDir, "settings.json"), JSON.stringify({ enabledModels: ["alpha-*", "localbox/*"] }));
    expect(readEnabledModels(tmpDir)).toEqual(["alpha-*", "localbox/*"]);
  });

  test("returns empty when file missing", () => {
    expect(readEnabledModels(tmpDir)).toEqual([]);
  });

  test("returns empty when enabledModels not set", () => {
    writeFileSync(join(tmpDir, "settings.json"), JSON.stringify({ theme: "dark" }));
    expect(readEnabledModels(tmpDir)).toEqual([]);
  });
});

describe("getAvailableTags", () => {
  test("returns unique sorted tags", () => {
    const tags = new Map([
      ["localbox", ["local"]],
      ["gateway", ["zdr", "cloud"]],
      ["cloudapi", ["cloud"]],
    ]);
    expect(getAvailableTags(tags)).toEqual(["cloud", "local", "zdr"]);
  });

  test("returns empty for empty map", () => {
    expect(getAvailableTags(new Map())).toEqual([]);
  });
});

describe("writePolicies", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "model-policy-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("writes policies to model-policies.json", () => {
    const policies = {
      "/some/project": { required: ["zdr"], anyOf: ["eu", "local"], comment: "test" },
    };
    writePolicies(tmpDir, policies);
    const content = JSON.parse(readFileSync(join(tmpDir, "model-policies.json"), "utf-8"));
    expect(content.policies).toEqual(policies);
  });

  test("overwrites existing file", () => {
    writeFileSync(join(tmpDir, "model-policies.json"), JSON.stringify({ policies: { old: { required: ["cloud"] } } }));
    const policies = { "/new": { required: ["local"] } };
    writePolicies(tmpDir, policies);
    const content = JSON.parse(readFileSync(join(tmpDir, "model-policies.json"), "utf-8"));
    expect(content.policies).toEqual(policies);
  });
});
