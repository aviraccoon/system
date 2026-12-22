/**
 * The subagent pin, the sandbox-marker guard, and the main-session guard. In a subagent, `write`
 * and `bash` in one message run in source order unless sandbox-bash owns the shell; in the main
 * session this extension leaves `bash` alone.
 */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASH_SANDBOX_ENV } from "../shared/sandbox";
import { createHarness, type Harness, type ScriptedResponse } from "../shared/testing/session-harness";
import sequentialBash from "./index";

async function runSession(
  options: { subagent: boolean; marker?: string },
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const savedSubagent = process.env.PI_SUBAGENT;
  const savedMarker = process.env[BASH_SANDBOX_ENV];
  if (options.subagent) process.env.PI_SUBAGENT = "1";
  else delete process.env.PI_SUBAGENT;
  if (options.marker !== undefined) process.env[BASH_SANDBOX_ENV] = options.marker;
  else delete process.env[BASH_SANDBOX_ENV];
  let harness: Harness | undefined;
  try {
    const responses: Array<ScriptedResponse | string> = [
      {
        toolCalls: [
          { name: "write", arguments: { path: "note.txt", content: "new\n" } },
          { name: "bash", arguments: { command: "cat note.txt" } },
        ],
      },
      "done",
    ];
    harness = await createHarness({
      tools: ["write", "bash"],
      extensions: [sequentialBash],
      responses,
      setup: ({ cwd }) => writeFileSync(join(cwd, "note.txt"), "old\n"),
    });
    await harness.run("write and read");
    await body(harness);
  } finally {
    await harness?.cleanup();
    if (savedSubagent === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = savedSubagent;
    if (savedMarker === undefined) delete process.env[BASH_SANDBOX_ENV];
    else process.env[BASH_SANDBOX_ENV] = savedMarker;
  }
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? [];
  return content.map((block) => block.text ?? "").join("");
}

test("in a subagent, bash runs after write in the same message and sees the written file", async () => {
  await runSession({ subagent: true }, async (harness) => {
    const results = harness.toolResults();
    expect(results.map((result) => result.toolName)).toEqual(["write", "bash"]);
    expect(results[0]?.isError).toBe(false);
    expect(results[1]?.isError).toBe(false);
    expect(textOf(results[1]?.result).trim()).toBe("new");
    const writeEnd = harness.events.findIndex(
      (event) => event.type === "tool_execution_end" && event.toolName === "write",
    );
    const bashStart = harness.events.findIndex(
      (event) => event.type === "tool_execution_start" && event.toolName === "bash",
    );
    expect(writeEnd).toBeGreaterThan(-1);
    expect(bashStart).toBeGreaterThan(writeEnd);
  });
});

test("with sandbox-bash active, the extension leaves the confined bash alone", async () => {
  await runSession({ subagent: true, marker: "bash" }, async (harness) => {
    const bashStart = harness.events.findIndex(
      (event) => event.type === "tool_execution_start" && event.toolName === "bash",
    );
    const writeEnd = harness.events.findIndex(
      (event) => event.type === "tool_execution_end" && event.toolName === "write",
    );
    expect(bashStart).toBeGreaterThan(-1);
    expect(writeEnd).toBeGreaterThan(-1);
    expect(bashStart).toBeLessThan(writeEnd);
  });
});

test("in the main session, the extension leaves bash parallel", async () => {
  await runSession({ subagent: false }, async (harness) => {
    const bashStart = harness.events.findIndex(
      (event) => event.type === "tool_execution_start" && event.toolName === "bash",
    );
    const writeEnd = harness.events.findIndex(
      (event) => event.type === "tool_execution_end" && event.toolName === "write",
    );
    expect(bashStart).toBeGreaterThan(-1);
    expect(writeEnd).toBeGreaterThan(-1);
    expect(bashStart).toBeLessThan(writeEnd);
  });
});
