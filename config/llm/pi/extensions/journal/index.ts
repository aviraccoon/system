/**
 * Pi journal extension.
 *
 * Injects global instructions and journal notes at session start,
 * nudges the agent to journal when context gets high, and supports
 * env var overrides:
 *   PI_SUBAGENT=1  - skip all journal behavior (set by subagent extension)
 *   LLM_VANILLA=1 - skip all custom context
 *   NO_JOURNAL=1  - skip journal reading (fresh session)
 *
 * Context building is shared with Claude Code and OpenCode via
 * shared/journal-context.ts. This extension adds pi-specific behavior:
 * event hooks, context nudge, compaction reminder.
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildJournalContext,
  getRecentNotes,
  loadJournalConfig,
  loadProjectMeta,
  projectFor,
} from "../shared/journal-context";

/** Context usage fraction (0-1) above which the agent gets a journal nudge. */
const CONTEXT_NUDGE_THRESHOLD = 0.7;
/** `customType` of the injected context message, on both the injection and the survivor check. */
const JOURNAL_CONTEXT_TYPE = "journal-context";

/**
 * Whether the injected context survived the compaction it just triggered. pi cuts at a `custom`
 * message like any other turn start, so the cut can land on this extension's own message and keep
 * it: the summary then starts after it, and a fresh copy would spend the whole context twice.
 */
function contextSurvived(branch: readonly SessionEntry[]): boolean {
  let firstKept: string | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "compaction") {
      firstKept = entry.firstKeptEntryId;
      break;
    }
  }
  if (!firstKept) return false;

  let inTail = false;
  for (const entry of branch) {
    if (entry.id === firstKept) inTail = true;
    if (inTail && entry.type === "custom_message" && entry.customType === JOURNAL_CONTEXT_TYPE) return true;
  }
  return false;
}

export default function journalExtension(pi: ExtensionAPI) {
  const isSubagent = process.env.PI_SUBAGENT === "1";
  const config = loadJournalConfig();
  let cachedContext = "";
  /** Inject on the next run: the session start, and again after a compaction. */
  let pendingContext = true;
  let nudged = false;

  async function loadContext(cwd: string, ctx: ExtensionContext) {
    if (isSubagent) return; // subagents have no journal context
    cachedContext = await buildJournalContext(config, cwd);

    if (process.env.LLM_VANILLA !== "1" && process.env.NO_JOURNAL !== "1") {
      const project = projectFor(config.notesDir, cwd);
      const projectName = project.name;
      const { meta } = await loadProjectMeta(project.dir);
      const result = await getRecentNotes(config.notesDir, projectName);
      pi.events.emit("journal:loaded", { projectName, notes: result.notes });

      if (result.exists) {
        const t = ctx.ui.theme;
        const notesPath = result.path;
        const desc = meta?.description ? ` — ${meta.description}` : "";
        const path = meta?.path ? ` ${meta.path}` : "";
        const parts: string[] = [
          `${t.fg("mdHeading", "[Journal]")} ${t.fg("dim", `${projectName}${desc}${path}`)} ${t.fg("dim", `${result.notes.length} notes`)} ${t.fg("dim", `file://${notesPath}`)}`,
        ];
        if (result.notes.length > 0) {
          parts.push(result.notes.map((n) => t.fg("dim", `  ${n.filename}`)).join("\n"));
        }

        if (result.todo) {
          const lines = result.todo.split("\n");
          const preview = lines.slice(0, 30).join("\n");
          const todoPath = `${notesPath}/TODO.md`;
          const suffix = lines.length > 30 ? `\n${t.fg("dim", `[and ${lines.length - 30} more lines]`)}` : "";
          parts.push(
            `${t.fg("mdHeading", "[TODO]")} ${t.fg("dim", `file://${todoPath}`)}\n${t.fg("dim", preview)}${suffix}`,
          );
        }

        ctx.ui.notify(parts.join("\n\n"), "info");
      }
    }
  }

  /**
   * Rebuild the cached context from disk. pi renders a throwing handler as a red extension-error
   * block with a stack trace, so a failed read reports one line instead and the run goes without
   * context.
   */
  async function rebuildContext(ctx: ExtensionContext) {
    try {
      await loadContext(ctx.cwd, ctx);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Journal context could not be rebuilt: ${reason}`, "error");
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    pendingContext = true;
    nudged = false;
    await loadContext(ctx.cwd, ctx);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (isSubagent || !pendingContext) return;
    if (!cachedContext) await rebuildContext(ctx);
    if (!cachedContext) {
      // Nothing to inject, and retrying on every prompt would re-read the whole tree and report
      // the same failure again: one report per session, until something rebuilds the context.
      pendingContext = false;
      return;
    }
    pendingContext = false;

    return {
      message: {
        customType: JOURNAL_CONTEXT_TYPE,
        content: cachedContext,
        display: false,
      },
    };
  });

  // Nudge the agent to journal when context is getting high
  pi.on("agent_end", async (_event, ctx) => {
    if (isSubagent || process.env.LLM_VANILLA === "1" || nudged) return;

    const usage = ctx.getContextUsage();
    if (!usage?.tokens) return;

    const model = ctx.model;
    if (!model?.contextWindow) return;

    const fraction = usage.tokens / model.contextWindow;
    if (fraction >= CONTEXT_NUDGE_THRESHOLD) {
      nudged = true;
      const pct = Math.round(fraction * 100);
      ctx.ui.notify(`Context at ${pct}% -- journal your progress before compaction erases it.`, "warning");
    }
  });

  pi.on("session_before_compact", async (_event, ctx) => {
    if (isSubagent || process.env.LLM_VANILLA === "1") return;
    ctx.ui.notify("Context compacting - journal your progress!", "warning");
    return undefined;
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (isSubagent || process.env.LLM_VANILLA === "1") return;
    if (contextSurvived(ctx.sessionManager.getBranch())) return;
    // Restore the context on the next run, and drop the cache so that run reads the notes again:
    // a replay would hand the session the notes from before it began.
    pendingContext = true;
    cachedContext = "";
  });
}
