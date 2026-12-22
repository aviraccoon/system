/**
 * Registers pi's built-in `bash` with `executionMode: "sequential"` for subagents. The subagent
 * spawn appends this extension after agent extensions, so `sandbox-bash` loads first; when it
 * activates it sets the sandbox marker and this extension returns without registering. When
 * `sandbox-bash` is absent or declines to activate, the marker stays unset and this extension supplies
 * the built-in shell with sequential execution. pi serializes a tool batch when any call is
 * sequential, so an edit and a shell command in the same assistant message run in source order.
 *
 * The main session uses the jobs extension's bash and this factory does nothing there.
 */
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BASH_SANDBOX_ENV } from "../shared/sandbox";
import { CONFINED_TOOL } from "../shared/shell-tools";

export default function sequentialBash(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT !== "1") return;
  // sandbox-bash sets this marker before this extension loads when its confined bash is active.
  if (process.env[BASH_SANDBOX_ENV] === CONFINED_TOOL) return;
  pi.registerTool({
    ...createBashToolDefinition(process.cwd()),
    executionMode: "sequential",
  });
}
