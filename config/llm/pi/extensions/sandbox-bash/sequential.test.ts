/**
 * The confined `bash` that replaces the built-in tool in a subagent is sequential: a batch with
 * `patch` and `bash` applies the patch before the shell command reads the file.
 */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import patchExtension from "../patch/index";
import { BASH_SANDBOX_ENV } from "../shared/sandbox";
import { createHarness, type Harness, type ScriptedResponse } from "../shared/testing/session-harness";
import sandboxBash from "./index";
import { nestable } from "./test-util";

test.skipIf(!nestable())(
  "the confined bash runs after a patch in the same message and sees the patched file",
  async () => {
    const savedSubagent = process.env.PI_SUBAGENT;
    const savedMarker = process.env[BASH_SANDBOX_ENV];
    process.env.PI_SUBAGENT = "1";
    delete process.env[BASH_SANDBOX_ENV];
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
      harness = await createHarness({
        tools: ["patch", "bash"],
        extensions: [patchExtension, sandboxBash],
        responses,
        setup: ({ cwd }) => writeFileSync(join(cwd, "note.txt"), "old\n"),
      });
      await harness.run("replace and read");
      const results = harness.toolResults();
      expect(results.map((result) => result.toolName)).toEqual(["patch", "bash"]);
      expect(results[0]?.isError).toBe(false);
      expect(results[1]?.isError).toBe(false);
      const bashResult = results[1]?.result as { content?: Array<{ type: string; text?: string }> } | undefined;
      const bashText = (bashResult?.content ?? []).map((block) => block.text ?? "").join("");
      expect(bashText).toBe("new\n");
      const patchEnd = harness.events.findIndex(
        (event) => event.type === "tool_execution_end" && event.toolName === "patch",
      );
      const bashStart = harness.events.findIndex(
        (event) => event.type === "tool_execution_start" && event.toolName === "bash",
      );
      expect(patchEnd).toBeGreaterThan(-1);
      expect(bashStart).toBeGreaterThan(patchEnd);
    } finally {
      await harness?.cleanup();
      if (savedSubagent === undefined) delete process.env.PI_SUBAGENT;
      else process.env.PI_SUBAGENT = savedSubagent;
      if (savedMarker === undefined) delete process.env[BASH_SANDBOX_ENV];
      else process.env[BASH_SANDBOX_ENV] = savedMarker;
    }
  },
  20_000,
);
