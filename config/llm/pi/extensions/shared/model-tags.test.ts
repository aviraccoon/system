import { describe, expect, test } from "bun:test";
import {
  deriveTags,
  describeGap,
  describeRule,
  type ModelHandling,
  ruleMatches,
  zdrDetail,
  zdrState,
} from "./model-tags";

/** A clean EU route: the only shape that earns `zdr`. */
const CLEAN: ModelHandling = {
  inferenceLocation: "EU",
  trainsOnPrompts: false,
  retainsPrompts: false,
  moderation: "off",
  subprocessors: "none",
  thirdParty: "none",
};

describe("zdrState", () => {
  test("a fully recorded clean route is clean", () => {
    expect(zdrState(CLEAN)).toBe("clean");
  });

  test("no compliance record at all is unrecorded", () => {
    expect(zdrState(undefined)).toBe("unrecorded");
  });

  test("training on is reported before anything else", () => {
    expect(zdrState({ ...CLEAN, trainsOnPrompts: true, retainsPrompts: true })).toBe("trains");
  });

  test("logging with no training is retaining", () => {
    expect(zdrState({ ...CLEAN, retainsPrompts: true })).toBe("retains");
  });

  test("a subprocessor that may read is retaining", () => {
    expect(zdrState({ ...CLEAN, subprocessors: "reads" })).toBe("retains");
  });

  test("a third party that may read is retaining", () => {
    expect(zdrState({ ...CLEAN, thirdParty: "reads" })).toBe("retains");
  });

  test("an unrecorded subprocessor answer is unrecorded, not retained", () => {
    expect(zdrState({ ...CLEAN, subprocessors: "unrecorded" })).toBe("unrecorded");
  });

  test("an unrecorded third-party answer is unrecorded", () => {
    expect(zdrState({ ...CLEAN, thirdParty: "unrecorded" })).toBe("unrecorded");
  });

  test("an unrecorded moderation answer is unrecorded", () => {
    expect(zdrState({ ...CLEAN, moderation: "unrecorded" })).toBe("unrecorded");
  });

  test("a recorded read outranks an unrecorded answer on the other axis", () => {
    expect(zdrState({ ...CLEAN, subprocessors: "reads", thirdParty: "unrecorded" })).toBe("retains");
    expect(zdrState({ ...CLEAN, subprocessors: "unrecorded", thirdParty: "reads" })).toBe("retains");
  });

  test("a moderation tier keeps it out of zdr but is its own state", () => {
    expect(zdrState({ ...CLEAN, moderation: "flagged" })).toBe("safety-retention");
    expect(zdrState({ ...CLEAN, moderation: "on" })).toBe("safety-retention");
  });
});

describe("zdrDetail", () => {
  test("names the absence rather than guessing a policy", () => {
    expect(zdrDetail({ ...CLEAN, subprocessors: "unrecorded" }, "unrecorded")).toBe("handling not recorded");
  });

  test("names retention without inventing a window", () => {
    expect(zdrDetail({ ...CLEAN, retainsPrompts: true }, "retains")).toBe("prompts may be kept after the request");
  });

  test("names a subprocessor reading content", () => {
    expect(zdrDetail({ ...CLEAN, subprocessors: "reads" }, "retains")).toBe("subprocessors may read");
  });

  test("distinguishes a flagged-prompt tier from routine review", () => {
    expect(zdrDetail({ ...CLEAN, moderation: "flagged" }, "safety-retention")).toBe("may keep flagged prompts");
    expect(zdrDetail({ ...CLEAN, moderation: "on" }, "safety-retention")).toBe("moderation reviews prompts");
  });

  test("distinguishes a reading subprocessor from a third party", () => {
    expect(zdrDetail({ ...CLEAN, thirdParty: "reads" }, "retains")).toBe("a third party may read");
  });
});

describe("deriveTags", () => {
  test("a clean EU route is eu and zdr", () => {
    expect(deriveTags(CLEAN).sort()).toEqual(["eu", "zdr"]);
  });

  test("locality is not inferred from EU membership", () => {
    expect(deriveTags({ ...CLEAN, inferenceLocation: "SI" }).sort()).toEqual(["eu", "zdr"]);
  });

  test("a model with no compliance record has no tags", () => {
    expect(deriveTags(undefined)).toEqual([]);
  });

  test("a US location is not eu", () => {
    expect(deriveTags({ ...CLEAN, inferenceLocation: "US" })).toEqual(["zdr"]);
  });

  test("moderation on earns the safety tier instead of zdr", () => {
    expect(deriveTags({ ...CLEAN, moderation: "flagged" }).sort()).toEqual(["eu", "zdr-safety"]);
  });

  test("an unrecorded answer earns neither zdr nor the safety tier", () => {
    expect(deriveTags({ ...CLEAN, subprocessors: "unrecorded" }).sort()).toEqual(["eu"]);
  });

  test("training on costs every zdr tier", () => {
    expect(deriveTags({ ...CLEAN, trainsOnPrompts: true }).sort()).toEqual(["eu"]);
  });
});

describe("ruleMatches", () => {
  test("required tags all have to be present", () => {
    expect(ruleMatches(["eu"], { required: ["eu", "zdr"] })).toBe(false);
    expect(ruleMatches(["eu", "zdr"], { required: ["eu", "zdr"] })).toBe(true);
  });

  test("anyOf admits one alternative without waiving required", () => {
    const rule = { required: ["zdr"], anyOf: ["eu", "local"] };
    expect(ruleMatches(["local", "zdr"], rule)).toBe(true);
    expect(ruleMatches(["zdr"], rule)).toBe(false);
  });

  test("the vault rule refuses an EU route that is not zdr", () => {
    expect(ruleMatches(["eu"], { required: ["zdr"], anyOf: ["eu", "local"] })).toBe(false);
  });

  test("the vault rule refuses a US route that is zdr", () => {
    expect(ruleMatches(["zdr"], { required: ["zdr"], anyOf: ["eu", "local"] })).toBe(false);
  });

  test("an empty anyOf is no constraint", () => {
    expect(ruleMatches(["eu"], { required: ["eu"], anyOf: [] })).toBe(true);
  });

  test("an empty rule accepts anything", () => {
    expect(ruleMatches([], { required: [] })).toBe(true);
  });
});

describe("describeRule", () => {
  test("names required tags and the anyOf alternative", () => {
    expect(describeRule({ required: ["zdr"], anyOf: ["eu", "local"] })).toBe("zdr and one of eu/local");
  });

  test("an empty rule reads as anything", () => {
    expect(describeRule({ required: [] })).toBe("anything");
  });
});

describe("describeGap", () => {
  test("names the missing required tag", () => {
    expect(describeGap(["eu"], { required: ["eu", "zdr"] })).toBe("needs zdr");
  });

  test("names an unsatisfied anyOf as alternatives", () => {
    expect(describeGap([], { required: [], anyOf: ["local", "zdr"] })).toBe("needs one of local/zdr");
  });

  test("a zdr route outside the accepted locations is told which it needs", () => {
    expect(describeGap(["zdr"], { required: ["zdr"], anyOf: ["eu", "local"] })).toBe("needs one of eu/local");
  });

  test("a policy satisfied only by cloud still reports it", () => {
    expect(describeGap(["cloud"], { required: ["cloud"] })).toBe("cloud");
  });

  test("reports what the model has when nothing is missing", () => {
    expect(describeGap(["eu", "zdr", "cloud"], { required: ["eu"] })).toBe("eu+zdr");
  });
});
