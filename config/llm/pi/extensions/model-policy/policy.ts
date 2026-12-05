/**
 * Model policy logic — pure functions, no pi imports.
 *
 * A policy states which tags a project accepts: every tag in `required` must
 * hold, and `anyOf` (when non-empty) narrows to at least one alternative. Tags
 * are derived per model by `shared/model-tags.ts`, so a policy names facts
 * rather than maintaining a list of allowed providers.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  deriveTags,
  describeGap,
  type ModelHandling,
  type PolicyRule,
  ruleMatches,
  zdrDetail,
  zdrState,
} from "../shared/model-tags";

// ── Types ────────────────────────────────────────────────────────────────────

export interface PolicyConfig extends PolicyRule {
  comment?: string;
}

export interface PoliciesFile {
  policies: Record<string, PolicyConfig>;
}

export interface ProviderEntry {
  tags?: string[];
  models?: unknown[];
  [key: string]: unknown;
}

export interface ModelsFile {
  providers?: Record<string, ProviderEntry>;
}

/** Minimal model shape for policy checks. `handling` is present when the
 * provider's catalogue records data handling per model. */
export interface ModelLike {
  provider: string;
  id: string;
  handling?: ModelHandling;
}

// ── Constants ────────────────────────────────────────────────────────────────

export const DEFAULT_TAGS: string[] = ["cloud"];

/** What every project gets without being asked: a host that trains on prompts, keeps
 * them, or lets anyone behind it read them is out. A model running on this machine
 * qualifies too: nothing leaves it, so `local` is an accepted way to meet the floor
 * as well as `zdr`. A project policy replaces this rule, so the way off it is written
 * down in `model-policies.json` and visible in that file, never a silent fallback. */
export const BASELINE_POLICY: PolicyConfig = { required: [], anyOf: ["zdr", "local"] };

// ── Config loading ───────────────────────────────────────────────────────────

/**
 * Load provider→tags mapping from models.json.
 * Unknown providers get DEFAULT_TAGS when looked up.
 */
export function loadProviderTags(agentDir: string): Map<string, string[]> {
  const modelsPath = join(agentDir, "models.json");
  const tags = new Map<string, string[]>();

  if (!existsSync(modelsPath)) return tags;

  try {
    const raw = JSON.parse(readFileSync(modelsPath, "utf-8")) as ModelsFile;
    if (raw.providers) {
      for (const [provider, config] of Object.entries(raw.providers)) {
        tags.set(provider, config.tags ?? DEFAULT_TAGS);
      }
    }
  } catch {
    // parse error — return empty
  }

  return tags;
}

/** Where a project's policies live inside the agent directory. One definition,
 * so a test placing a file and the loader reading it cannot disagree. */
export function policiesPath(agentDir: string): string {
  return join(agentDir, "model-policies.json");
}

/**
 * Load project policies from model-policies.json.
 *
 * Throws on a file it cannot read or parse, and on a policy written in the old
 * `requireTags` shape. A policy file that half-loads would read as "no policy",
 * which is the one thing a project's privacy setting must never do silently.
 */
export function loadPolicies(agentDir: string): Record<string, PolicyConfig> {
  const file = policiesPath(agentDir);

  if (!existsSync(file)) return {};

  let raw: PoliciesFile;
  try {
    raw = JSON.parse(readFileSync(file, "utf-8")) as PoliciesFile;
  } catch (error) {
    throw new Error(
      `${file} is not valid JSON (${error instanceof Error ? error.message : String(error)}); fix it, because a project's policy cannot be left unread.`,
    );
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${file} must hold an object with a \`policies\` map, so nothing could be read; fix it.`);
  }

  const policies = raw.policies ?? {};
  if (typeof policies !== "object" || Array.isArray(policies)) {
    throw new Error(`${file} needs a \`policies\` map of project paths, so nothing could be read; fix it.`);
  }
  const faults: string[] = [];
  for (const [path, policy] of Object.entries(policies)) {
    if (typeof policy !== "object" || policy === null || Array.isArray(policy)) {
      faults.push(`${path} is not an object. Use \`{"required": ["zdr"], "anyOf": ["eu", "local"]}\`.`);
      continue;
    }
    if ((policy as { requireTags?: unknown }).requireTags !== undefined) {
      faults.push(
        `${path} still uses \`requireTags\`, which is gone. Write \`required\` (all must hold) and \`anyOf\` (at least one of) instead.`,
      );
      continue;
    }
    if (!Array.isArray(policy.required)) {
      faults.push(`${path} has no \`required\` array. Use \`{"required": ["zdr"], "anyOf": ["eu", "local"]}\`.`);
    } else if (policy.required.length === 0) {
      faults.push(
        `${path} requires nothing, so every model passes it. Name at least one tag. To drop the project's policy and fall back to the baseline, delete its entry.`,
      );
    }
    if (policy.anyOf !== undefined && !Array.isArray(policy.anyOf)) {
      faults.push(`${path} has a non-array \`anyOf\`; it must be a list of tags.`);
    }
  }
  if (faults.length > 0) {
    throw new Error(`Model policies need updating:\n${faults.map((f) => `  - ${f}`).join("\n")}\nFile: ${file}`);
  }

  return policies;
}

/**
 * The policy in force for a project: its own entry, or the baseline when it has
 * none. A project cannot end up with no policy at all, because the absence of an
 * entry is the case ZDR has to cover by default.
 */
export function resolvePolicy(policies: Record<string, PolicyConfig>, cwd: string): PolicyConfig {
  return policies[cwd] ?? BASELINE_POLICY;
}

/** Whether this project's rule is the baseline rather than one it states. The
 * status line says so, so a default is never mistaken for a decision. */
export function isBaselinePolicy(policies: Record<string, PolicyConfig>, cwd: string): boolean {
  return policies[cwd] === undefined;
}

/**
 * Read enabledModels from global settings.json.
 */
export function readEnabledModels(agentDir: string): string[] {
  const settingsPath = join(agentDir, "settings.json");
  if (!existsSync(settingsPath)) return [];
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
    if (Array.isArray(settings.enabledModels)) {
      return settings.enabledModels as string[];
    }
  } catch {
    // ignore
  }
  return [];
}

// ── Tag matching ─────────────────────────────────────────────────────────────

/**
 * Get tags for a model: derived from its own recorded facts when the provider's
 * catalogue carries them, and from the provider's tag list otherwise. Derived
 * tags win because they describe that endpoint rather than its vendor.
 */
export function getModelTags(model: ModelLike, providerTags: Map<string, string[]>): string[] {
  if (model.handling !== undefined) return deriveTags(model.handling);
  return providerTags.get(model.provider) ?? DEFAULT_TAGS;
}

/** Whether a model satisfies a policy. */
export function modelComplies(model: ModelLike, policy: PolicyConfig, providerTags: Map<string, string[]>): boolean {
  return ruleMatches(getModelTags(model, providerTags), policy);
}

/** What a model lacks, in words the picker uses too: the tag gap, then the
 * data-handling fact behind it. The detail explains a `zdr` verdict, so it is added
 * only when the rule wants `zdr` and the model lacks it. */
export function escapeReason(model: ModelLike, policy: PolicyConfig, tags: Map<string, string[]>): string {
  const declared = getModelTags(model, tags);
  const gap = describeGap(declared, policy);
  const handling = model.handling;
  const wantsZdr = [...policy.required, ...(policy.anyOf ?? [])].includes("zdr") && !declared.includes("zdr");
  if (handling === undefined || !wantsZdr) return gap;
  return `${gap} (${zdrDetail(handling, zdrState(handling))})`;
}

/** The policies a `/policy` run may edit, or the fault it must report instead of
 * writing. Callers never write from the second shape: writing from an empty map
 * would drop every other project's rule. */
export function loadForEditing(agentDir: string): { policies: Record<string, PolicyConfig> } | { error: string } {
  try {
    return { policies: loadPolicies(agentDir) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Every tag the editor offers: what any configured provider carries, the fixed
 * vocabulary, and any tag the project's own rule names, so saving cannot drop one
 * the editor has no row for. */
export function editorTags(
  providerTags: Map<string, string[]>,
  vocabulary: readonly string[],
  rule?: PolicyRule,
): string[] {
  const declared = [...(rule?.required ?? []), ...(rule?.anyOf ?? [])];
  return [...new Set([...getAvailableTags(providerTags), ...vocabulary, ...declared])].sort();
}

/** What `/policy` does once the editor closes: the policies map it writes and the
 * rule now in force. Cancel leaves the file alone, removal drops the entry so the
 * baseline applies. Pure, so the write path is testable without a session. */
export function applyEditor(
  policies: Record<string, PolicyConfig>,
  cwd: string,
  result: { required: string[]; anyOf: string[] } | "none" | null,
): { policies: Record<string, PolicyConfig>; policy: PolicyConfig; changed: boolean; removed: boolean } {
  const current = policies[cwd];
  if (result === null) {
    return { policies, policy: resolvePolicy(policies, cwd), changed: false, removed: false };
  }
  const next = { ...policies };
  if (result === "none") {
    if (current === undefined) return { policies, policy: BASELINE_POLICY, changed: false, removed: false };
    delete next[cwd];
    return { policies: next, policy: resolvePolicy(next, cwd), changed: true, removed: true };
  }
  const policy: PolicyConfig = { required: [...result.required], comment: current?.comment };
  if (result.anyOf.length > 0) policy.anyOf = [...result.anyOf];
  next[cwd] = policy;
  return { policies: next, policy, changed: true, removed: false };
}

/** How a tag stands in the policy being edited: it must hold, it is one of the
 * accepted alternatives, or it is not named at all. */
export type TagMode = "required" | "allowed" | "off";

export const MODE_CYCLE: Record<TagMode, TagMode> = { off: "required", required: "allowed", allowed: "off" };

export function modeOf(tag: string, rule: PolicyRule): TagMode {
  if (rule.required.includes(tag)) return "required";
  if ((rule.anyOf ?? []).includes(tag)) return "allowed";
  return "off";
}

/** The rule as the editor's per-tag modes describe it. Tags are emitted in the
 * order the editor shows them, so two identical rules always write identically. */
export function ruleFromModes(modes: Map<string, TagMode>): { required: string[]; anyOf: string[] } {
  const required: string[] = [];
  const anyOf: string[] = [];
  for (const [tag, mode] of modes) {
    if (mode === "required") required.push(tag);
    else if (mode === "allowed") anyOf.push(tag);
  }
  return { required, anyOf };
}

/**
 * Find first compliant model from a list.
 * Returns undefined if none match.
 */
export function findCompliantFromList<T extends ModelLike>(
  models: T[],
  policy: PolicyConfig,
  providerTags: Map<string, string[]>,
): T | undefined {
  return models.find((m) => modelComplies(m, policy, providerTags));
}

/**
 * Expand an enabledModels pattern against available models.
 * Supports exact match ("provider/model-id") and wildcard ("provider/*").
 * Returns matching models in the order they appear in availableModels.
 */
export function expandPattern<T extends ModelLike>(pattern: string, availableModels: T[]): T[] {
  const parts = pattern.split("/");
  if (parts.length < 2) return [];
  const provider = parts[0];
  const modelId = parts.slice(1).join("/");

  if (modelId === "*") {
    return availableModels.filter((m) => m.provider === provider);
  }

  return availableModels.filter((m) => m.provider === provider && m.id === modelId);
}

// ── Tags ─────────────────────────────────────────────────────────────────────

/** Get all unique tags from the provider tags map. */
export function getAvailableTags(providerTags: Map<string, string[]>): string[] {
  const tags = new Set<string>();
  for (const tagList of providerTags.values()) {
    for (const tag of tagList) {
      tags.add(tag);
    }
  }
  return [...tags].sort();
}

// ── Policy file writing ──────────────────────────────────────────────────────

export function writePolicies(agentDir: string, policies: Record<string, PolicyConfig>): void {
  writeFileSync(policiesPath(agentDir), `${JSON.stringify({ policies }, null, 2)}\n`, "utf-8");
}
