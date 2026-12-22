/**
 * `bash` is a sequential tool: pi serializes the whole batch when any call declares
 * `executionMode: "sequential"`, so a batch with `patch` and `bash` applies the patch before the
 * shell command reads the file.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import patchExtension from "../patch/index";
import { createHarness, type Harness, type ScriptedResponse } from "../shared/testing/session-harness";
import { createJobBashTool } from "./bash-tool";

test("bash runs after a patch in the same message and sees the patched file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-sequential-"));
  // The job manager hooks stay out: the tool's order is what this pin covers, and the ticker's
  // delayed footer refresh outlives the harness session.
  const bashTool: ExtensionFactory = (pi) => {
    pi.registerTool(
      createJobBashTool({
        dir,
        foregroundMs: 1000,
        hooks: { track: () => {}, promoted: () => {} },
      }),
    );
  };
  let harness: Harness | undefined;
  try {
    const responses: Array<ScriptedResponse | string> = [
      {
        toolCalls: [
          { name: "patch", arguments: { path: "note.txt", edits: [{ oldText: "old\n", newText: "new\n" }] } },
          { name: "bash", arguments: { command: "cat note.txt" } },
        ],
      },
      "done",
    ];
    const live = await createHarness({
      tools: ["patch", "bash"],
      extensions: [bashTool, patchExtension],
      responses,
      setup: ({ cwd }) => writeFileSync(join(cwd, "note.txt"), "old\n"),
    });
    harness = live;
    await live.run("replace and read");
    const results = live.toolResults();
    expect(results.map((result) => result.toolName)).toEqual(["patch", "bash"]);
    expect(results[0]?.isError).toBe(false);
    expect(results[1]?.isError).toBe(false);
    const bashResult = results[1]?.result as { content?: Array<{ type: string; text?: string }> } | undefined;
    const bashText = (bashResult?.content ?? []).map((block) => block.text ?? "").join("");
    expect(bashText).toBe("new\n");
    const patchEnd = live.events.findIndex(
      (event) => event.type === "tool_execution_end" && event.toolName === "patch",
    );
    const bashStart = live.events.findIndex(
      (event) => event.type === "tool_execution_start" && event.toolName === "bash",
    );
    expect(patchEnd).toBeGreaterThan(-1);
    expect(bashStart).toBeGreaterThan(patchEnd);
  } finally {
    await harness?.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
