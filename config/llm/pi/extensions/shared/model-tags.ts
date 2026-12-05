/**
 * Tags derived from a model's own recorded facts, and the policy that decides
 * which tags a project accepts.
 *
 * Tags are independent observations about one model, never a ranking: a route
 * can be `eu` and `zdr` at once, and `zdr` says nothing about where it runs.
 * A policy composes them (`required` all hold, `anyOf` at least one), so what a
 * project demands lives in its policy file, not in the tag vocabulary.
 *
 * The conservative direction is deliberate and matches what a gateway does when
 * it cannot establish a data policy: a fact nobody recorded is treated as a
 * risk, not as a clean one.
 */

import { EU_MEMBER_STATES } from "./geo";

/** Where a model runs and what its host records about data. A fact about one
 * route: the same checkpoint served elsewhere answers differently. */
export interface ModelHandling {
  /** Where inference runs: an ISO alpha-2 country code or a region label. */
  inferenceLocation?: string;
  /** True unless the catalogue records `training: no`. */
  trainsOnPrompts: boolean;
  /** True unless the catalogue records `logging: none`. */
  retainsPrompts: boolean;
  /** How much a safety classifier may see: `none` is off, `flagged` reviews
   * only what a classifier flags, `on` reviews prompts routinely. */
  moderation: ModerationState;
  /** Whether a host behind this one may read the prompt. */
  subprocessors: AccessState;
  /** Whether an unrelated third party may read the prompt. */
  thirdParty: AccessState;
}

/** `unrecorded` means the catalogue never answered, which is not `none`. */
export type AccessState = "none" | "reads" | "unrecorded";

export type ModerationState = "off" | "flagged" | "on" | "unrecorded";

/** Also the region label a catalogue may use instead of a country code. */
const EU_LOCATIONS: ReadonlySet<string> = new Set(["EU", ...EU_MEMBER_STATES]);

/** Why a model does or does not hold the `zdr` tag. Ordered by severity, so a
 * recorded objection is reported before an unrecorded answer. */
export type ZdrState = "trains" | "retains" | "unrecorded" | "safety-retention" | "clean";

/**
 * How a model's data handling measures up. `trains` and `retains` are recorded
 * objections; `unrecorded` is the absence of an answer and is treated as a risk,
 * the fail-closed direction a gateway takes with an unknown provider.
 */
export function zdrState(handling: ModelHandling | undefined): ZdrState {
  if (!handling) return "unrecorded";
  if (handling.trainsOnPrompts) return "trains";
  if (handling.retainsPrompts) return "retains";
  if (handling.subprocessors === "reads" || handling.thirdParty === "reads") return "retains";
  if (handling.subprocessors === "unrecorded" || handling.thirdParty === "unrecorded") return "unrecorded";
  if (handling.moderation === "unrecorded") return "unrecorded";
  if (handling.moderation !== "off") return "safety-retention";
  return "clean";
}

/** One line naming what the state means for the data. */
export function zdrDetail(handling: ModelHandling | undefined, state: ZdrState): string {
  switch (state) {
    case "trains":
      return "training on prompts is not ruled out";
    case "retains":
      if (handling?.retainsPrompts) return "prompts may be kept after the request";
      return handling?.subprocessors === "reads" ? "subprocessors may read" : "a third party may read";
    case "unrecorded":
      return "handling not recorded";
    case "safety-retention":
      return handling?.moderation === "flagged" ? "may keep flagged prompts" : "moderation reviews prompts";
    case "clean":
      return "no training, no retention, no subprocessors";
  }
}

/** Tags a catalogue can establish from a model's own handling record.
 * `zdr-safety` is the middle tier: nothing trains and no one reads, but a
 * classifier may keep what it flags. */
export function deriveTags(handling: ModelHandling | undefined): string[] {
  const tags: string[] = [];
  const location = handling?.inferenceLocation;
  if (location !== undefined && EU_LOCATIONS.has(location)) tags.push("eu");
  const state = zdrState(handling);
  if (state === "clean") tags.push("zdr");
  else if (state === "safety-retention") tags.push("zdr-safety");
  return tags;
}

/** One clause set as a project states it. */
export interface PolicyRule {
  /** Every tag here must be present. */
  required: string[];
  /** At least one must be present when this is non-empty; empty means no constraint. */
  anyOf?: string[];
}

/** Whether a tag set satisfies a rule. `required` empty leaves `anyOf` to decide alone,
 * which is how the baseline admits `zdr` or `local`. */
export function ruleMatches(tags: readonly string[], rule: PolicyRule): boolean {
  const has = new Set(tags);
  if (!rule.required.every((tag) => has.has(tag))) return false;
  const anyOf = rule.anyOf ?? [];
  return anyOf.length === 0 || anyOf.some((tag) => has.has(tag));
}

/** Human-readable form of a rule: `zdr and one of eu/local`. Used by the status
 * pill and the notices, so the wording a person sees is the rule that decided
 * their model. */
export function describeRule(rule: PolicyRule): string {
  const parts = [...rule.required];
  const anyOf = rule.anyOf ?? [];
  if (anyOf.length > 0) parts.push(`one of ${anyOf.join("/")}`);
  return parts.length === 0 ? "anything" : parts.join(" and ");
}

/** What a model has against what the rule wants: the gap, named. A model that
 * satisfies the rule reports what it has instead, which is what a status line
 * wants to show when nothing is wrong. */
export function describeGap(tags: readonly string[], rule: PolicyRule): string {
  const has = new Set(tags);
  const missing = rule.required.filter((tag) => !has.has(tag));
  const anyOf = rule.anyOf ?? [];
  const anyOfMissing = anyOf.length > 0 && !anyOf.some((tag) => has.has(tag));
  const parts = [...missing];
  if (anyOfMissing) parts.push(`one of ${anyOf.join("/")}`);
  if (parts.length > 0) return `needs ${parts.join(" and ")}`;
  const present = [...has].filter((tag) => tag !== "cloud" || rule.required.includes(tag));
  return present.length > 0 ? present.sort().join("+") : "no tags recorded";
}
