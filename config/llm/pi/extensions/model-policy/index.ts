/**
 * Model Policy Extension
 *
 * A project states which model facts it accepts; a model whose provider's
 * catalogue records its data handling is tagged from those facts, and one whose
 * provider carries a tag list in models.json is tagged from that.
 *
 * Policy file (~/.pi/agent/model-policies.json):
 * {
 *   "policies": {
 *     "/home/you/projects/my-journal": {
 *       "required": ["zdr"],
 *       "anyOf": ["eu", "local"],
 *       "comment": "Personal journal"
 *     }
 *   }
 * }
 *
 * `required` tags must all hold; `anyOf`, when present, narrows to at least one. An
 * entry must name at least one `required` tag, because one that requires nothing reads
 * as a policy while accepting everything.
 * There is no legacy shape: an old `requireTags` entry is a load error, because a
 * policy that half-loads would read as "unrestricted".
 *
 * Enforcement:
 * - session_start: validate the current model, switch to a compliant one; a continuing
 *   session (resumed, forked or reloaded) keeps the model it is on
 * - model_select: honour an explicit in-session choice, but say what it costs
 * - before_provider_request: one notice per model that escapes the policy
 * - /policy: cycle each tag through required / allowed / off
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { describeGap, describeRule, type PolicyRule } from "../shared/model-tags";
import {
  applyEditor,
  BASELINE_POLICY,
  editorTags,
  escapeReason,
  expandPattern,
  findCompliantFromList,
  getModelTags,
  isBaselinePolicy,
  loadForEditing,
  loadPolicies,
  loadProviderTags,
  MODE_CYCLE,
  type ModelLike,
  modelComplies,
  modeOf,
  type PolicyConfig,
  readEnabledModels,
  resolvePolicy,
  ruleFromModes,
  type TagMode,
  writePolicies,
} from "./policy";

// ── Compliant model resolution ───────────────────────────────────────────────

/**
 * Find a compliant model. Priority:
 * 1. First model from enabledModels (settings) that matches required tags
 * 2. First available model from registry that matches required tags
 */
async function findCompliantModel(
  policy: PolicyConfig,
  providerTags: Map<string, string[]>,
  modelRegistry: ExtensionContext["modelRegistry"],
): Promise<Model<Api> | undefined> {
  const allAvailable = modelRegistry.getAvailable();

  // Try enabledModels first (user's preferred order)
  const enabledModels = readEnabledModels(getAgentDir());
  if (enabledModels.length > 0) {
    for (const pattern of enabledModels) {
      const candidates = expandPattern(pattern, allAvailable);
      const match = findCompliantFromList(candidates, policy, providerTags);
      if (match) return match;
    }
  }

  // Fallback: scan all available models for first compliant
  return findCompliantFromList(allAvailable, policy, providerTags);
}

// ── Policy selector UI ───────────────────────────────────────────────────────

/** Tags a model can carry, including ones no configured provider currently uses,
 * so the editor can express a rule before a provider that meets it exists. */
const TAG_VOCABULARY: readonly string[] = ["local", "eu", "zdr", "zdr-safety", "cloud"];

/**
 * Policy editor. `space` cycles a tag required → allowed → off; an empty
 * `required` set would accept every model, so confirming it is refused rather
 * than written. The last row removes the policy entirely, which is a different
 * act from requiring nothing.
 */
function showPolicySelector(
  availableTags: string[],
  current: PolicyRule | undefined,
  ctx: ExtensionContext,
): Promise<{ required: string[]; anyOf: string[] } | null | "none"> {
  return ctx.ui.custom((tui, theme, _kb, done) => {
    const modes = new Map<string, TagMode>(availableTags.map((tag) => [tag, current ? modeOf(tag, current) : "off"]));
    let selectedIndex = 0;
    let refusal: string | undefined;
    const accent = (s: string) => theme.fg("accent", s);
    const dim = (s: string) => theme.fg("dim", s);
    const rows = () => [...availableTags, "\u0000none"];

    function render(width: number): string[] {
      const lines: string[] = [];
      lines.push(accent("─".repeat(width)));
      lines.push(accent(theme.bold("Model Policy")));
      lines.push(dim("space cycles required → allowed → off · required must all hold · allowed needs one"));
      lines.push("");

      for (let i = 0; i < availableTags.length; i++) {
        const tag = availableTags[i];
        const mode = modes.get(tag) ?? "off";
        const focused = i === selectedIndex;
        const marker =
          mode === "required"
            ? theme.fg("success", "● required")
            : mode === "allowed"
              ? theme.fg("accent", "◐ allowed ")
              : dim("○ off     ");
        lines.push(`${focused ? accent("▸ ") : "  "}${marker}  ${focused ? theme.bold(tag) : tag}`);
      }

      const noneFocused = selectedIndex === availableTags.length;
      const noneRow = current === undefined ? "(no policy on this project)" : "(remove policy)";
      lines.push(`${noneFocused ? accent("▸ ") : "  "}${dim(noneRow)}`);

      lines.push("");
      if (refusal !== undefined) lines.push(theme.fg("error", refusal));
      lines.push(dim("↑↓ move · space cycle · enter save · esc cancel"));
      lines.push(accent("─".repeat(width)));
      return lines;
    }

    return {
      render,
      invalidate() {},
      handleInput(data: string) {
        const total = rows().length;
        if (matchesKey(data, Key.up)) selectedIndex = (selectedIndex - 1 + total) % total;
        else if (matchesKey(data, Key.down)) selectedIndex = (selectedIndex + 1) % total;
        else if (matchesKey(data, Key.space)) {
          const tag = availableTags[selectedIndex];
          if (tag === undefined) {
            refusal = undefined;
          } else {
            modes.set(tag, MODE_CYCLE[modes.get(tag) ?? "off"]);
            refusal = undefined;
          }
        } else if (matchesKey(data, Key.enter)) {
          if (selectedIndex === availableTags.length) {
            done(current === undefined ? null : "none");
            return;
          }
          const rule = ruleFromModes(modes);
          if (rule.required.length === 0) {
            refusal = "Nothing is required, so every model would pass. Require at least one tag.";
            tui.requestRender();
            return;
          }
          done(rule);
          return;
        } else if (matchesKey(data, Key.escape)) {
          done(null);
          return;
        }
        tui.requestRender();
      },
    };
  });
}

// ── Extension ────────────────────────────────────────────────────────────────

export default function modelPolicyExtension(pi: ExtensionAPI) {
  let activePolicy: PolicyConfig | undefined;
  let providerTags: Map<string, string[]> = new Map();
  let isReverting = false;
  /** Models already reported as escaping the policy, so one session says it once. */
  const noticed = new Set<string>();

  // ── /policy command ────────────────────────────────────────────────────

  pi.registerCommand("policy", {
    description: "Set model policy for this project",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/policy requires interactive mode", "error");
        return;
      }

      const agentDir = getAgentDir();
      const tags = loadProviderTags(agentDir);
      const loaded = loadForEditing(agentDir);
      if ("error" in loaded) {
        ctx.ui.notify(`${loaded.error}\nFix the file before using /policy.`, "error");
        return;
      }
      const policies = loaded.policies;
      const currentPolicy = policies[ctx.cwd];
      const availableTags = editorTags(tags, TAG_VOCABULARY, currentPolicy);
      const result = await showPolicySelector(availableTags, currentPolicy, ctx);

      if (result === null) {
        ctx.ui.notify("Cancelled", "info");
        return;
      }

      const applied = applyEditor(policies, ctx.cwd, result);
      if (!applied.changed) {
        ctx.ui.notify(`This project already uses the baseline: ${describeRule(BASELINE_POLICY)}.`, "info");
        return;
      }
      writePolicies(agentDir, applied.policies);
      activePolicy = applied.policy;
      providerTags = tags;
      // A rule written now overrides a model this session's history restored.
      const options = applied.removed ? { baseline: true, kept: false } : { kept: false };
      ctx.ui.notify(
        applied.removed
          ? `Policy removed. This project falls back to the baseline: ${describeRule(applied.policy)}.`
          : `Policy set: ${describeRule(applied.policy)}.`,
        "info",
      );
      await applyPolicy(ctx, options);
    },
  });

  // ── session_start: load config, validate, auto-switch ──────────────────

  pi.on("session_start", async (event, ctx) => {
    const agentDir = getAgentDir();
    providerTags = loadProviderTags(agentDir);
    // Nothing from a previous session survives into this one: not the rule, not
    // the pill, not the models already reported.
    activePolicy = undefined;
    noticed.clear();
    ctx.ui.setStatus("policy", undefined);

    // A policy file that cannot be read must not leave the session unpoliced. pi
    // contains a throwing handler and carries on, so the failure is reported and
    // the baseline is enforced in its place.
    let policies: Record<string, PolicyConfig>;
    try {
      policies = loadPolicies(agentDir);
    } catch (error) {
      activePolicy = BASELINE_POLICY;
      ctx.ui.notify(
        `${error instanceof Error ? error.message : String(error)}\nEnforcing the baseline until it is fixed: ${describeRule(BASELINE_POLICY)}.`,
        "error",
      );
      await applyPolicy(ctx, { baseline: true, kept: false });
      return;
    }

    activePolicy = resolvePolicy(policies, ctx.cwd);
    const baseline = isBaselinePolicy(policies, ctx.cwd);
    // Any reason but a fresh start means the model came from somewhere the user
    // already decided: a resumed or forked branch restored it, and a reload is the
    // same session continuing.
    const kept = event.reason !== "startup" && event.reason !== "new";
    await applyPolicy(ctx, { baseline, kept });
  });

  // ── model_select: an explicit choice is honoured, and named ────────────

  pi.on("model_select", async (event, ctx) => {
    if (!activePolicy || isReverting) return;
    setPolicyStatus(activePolicy, event.model, providerTags, ctx);
  });

  // ── before_provider_request: one notice per model that escapes ─────────

  pi.on("before_provider_request", (_event, ctx) => {
    if (!activePolicy) return;
    const currentModel = ctx.model;
    if (!currentModel) return;
    if (modelComplies(currentModel, activePolicy, providerTags)) return;
    const id = `${currentModel.provider}/${currentModel.id}`;
    if (noticed.has(id)) return;
    noticed.add(id);
    ctx.ui.notify(
      `${id} escapes this project's policy: ${escapeReason(currentModel, activePolicy, providerTags)}.`,
      "warning",
    );
  });

  // ── Shared logic ───────────────────────────────────────────────────────

  /** The pill reports the current model's standing, never the policy restated:
   * a compliant model shows the tags it earned, an escaping one shows what it
   * is missing, so the line cannot claim a policy the session is not meeting. */
  function setPolicyStatus(
    policy: PolicyConfig,
    model: ModelLike | undefined,
    tags: Map<string, string[]>,
    ctx: ExtensionContext,
  ): void {
    if (!model) {
      ctx.ui.setStatus("policy", `policy ${describeRule(policy)}`);
      return;
    }
    if (modelComplies(model, policy, tags)) {
      ctx.ui.setStatus("policy", `policy ${describeGap(getModelTags(model, tags), policy)}`);
      return;
    }
    ctx.ui.setStatus("policy", `off-policy: ${escapeReason(model, policy, tags)}`);
  }

  async function applyPolicy(
    ctx: ExtensionContext,
    /** `baseline` labels the rule as inherited; `kept` allows a model the
     * session's own history restored to stay put. */
    options: { baseline?: boolean; kept?: boolean } = {},
  ): Promise<void> {
    if (!activePolicy) return;

    const currentModel = ctx.model;
    const rule = describeRule(activePolicy);
    const ruleText = options.baseline ? `baseline (${rule})` : `policy ${rule}`;

    if (!currentModel) {
      const compliant = await findCompliantModel(activePolicy, providerTags, ctx.modelRegistry);
      if (compliant) {
        await pi.setModel(compliant);
        ctx.ui.notify(`Model policy ${ruleText}. Using ${compliant.provider}/${compliant.id}.`, "info");
        setPolicyStatus(activePolicy, compliant, providerTags, ctx);
      } else {
        ctx.ui.notify(`Model policy ${ruleText}, but no available model satisfies it.`, "error");
        setPolicyStatus(activePolicy, undefined, providerTags, ctx);
      }
      return;
    }

    if (modelComplies(currentModel, activePolicy, providerTags)) {
      setPolicyStatus(activePolicy, currentModel, providerTags, ctx);
      return;
    }

    // The model escaped the policy. A continuing session keeps the model it is on, and
    // a person's earlier choice is the same decision; a fresh start has neither and
    // moves instead.
    const kept = options.kept === true;
    const compliant = await findCompliantModel(activePolicy, providerTags, ctx.modelRegistry);

    if (compliant && !kept) {
      isReverting = true;
      try {
        await pi.setModel(compliant);
        ctx.ui.notify(
          `Model policy ${ruleText}. Switched from ${currentModel.provider}/${currentModel.id} (${escapeReason(currentModel, activePolicy, providerTags)}) to ${compliant.provider}/${compliant.id}.`,
          "warning",
        );
        setPolicyStatus(activePolicy, compliant, providerTags, ctx);
      } finally {
        isReverting = false;
      }
      return;
    }

    if (compliant) {
      ctx.ui.notify(
        `Model policy ${ruleText}. Staying on ${currentModel.provider}/${currentModel.id} at this session's choice: ${escapeReason(currentModel, activePolicy, providerTags)}.`,
        "warning",
      );
    } else {
      ctx.ui.notify(
        `Model policy ${ruleText}. ${currentModel.provider}/${currentModel.id} escapes it and no available model satisfies it.`,
        "error",
      );
    }
    setPolicyStatus(activePolicy, currentModel, providerTags, ctx);
  }
}
