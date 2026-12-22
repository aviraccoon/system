import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import sequentialBash from "../sequential-bash/index";
import { BASH_SANDBOX_ENV } from "../shared/sandbox";
import { createHarness, type Harness, type ScriptedResponse } from "../shared/testing/session-harness";
import sandboxBash from "./index";
import { nestable } from "./test-util";

const webTools = (pi: ExtensionAPI) => {
  for (const name of ["web_search", "web_fetch"]) {
    pi.registerTool({
      name,
      label: name,
      description: `synthetic ${name}`,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text" as const, text: "synthetic" }], details: {} }),
    });
  }
};

const NETWORK_COMMAND = "/usr/bin/nc -z -G 1 127.0.0.1 1 2>&1 | /bin/cat";

async function runSession(
  subagent: string | undefined,
  tools: string[],
  responses: Array<ScriptedResponse | string>,
  body: (harness: Harness) => Promise<void>,
): Promise<void> {
  const savedSubagent = process.env.PI_SUBAGENT;
  const savedMarker = process.env[BASH_SANDBOX_ENV];
  if (subagent === undefined) delete process.env.PI_SUBAGENT;
  else process.env.PI_SUBAGENT = subagent;
  delete process.env[BASH_SANDBOX_ENV];
  let harness: Harness | undefined;
  try {
    harness = await createHarness({ tools, extensions: [webTools, sandboxBash, sequentialBash], responses });
    await body(harness);
  } finally {
    await harness?.cleanup();
    if (savedSubagent === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = savedSubagent;
    if (savedMarker === undefined) delete process.env[BASH_SANDBOX_ENV];
    else process.env[BASH_SANDBOX_ENV] = savedMarker;
  }
}

test.skipIf(!nestable())(
  "subagent override does not point at the confined bash and names only active web tools",
  async () => {
    const responses: Array<ScriptedResponse | string> = [
      { toolCalls: [{ name: "bash", arguments: { command: NETWORK_COMMAND } }] },
      "finished",
    ];
    await runSession("1", ["bash", "web_fetch"], responses, async (harness) => {
      await harness.run("check the network");
      expect(harness.session.resourceLoader.getExtensions().errors).toEqual([]);
      const results = harness.toolResults();
      expect(results.map((result) => result.toolName)).toEqual(["bash"]);
      const [result] = results;
      expect(result?.isError).toBe(false);
      const text = JSON.stringify(result?.result);
      expect(text).toContain("No shell in this process can reach the network");
      expect(text).toContain("use `web_fetch` for web requests, or report the need instead of retrying.");
      expect(text).not.toContain("`bash`");
      expect(text).not.toContain("web_search");
    });
  },
  20_000,
);

test.skipIf(!nestable())(
  "main session appends the network hint and names only active tools",
  async () => {
    const responses: Array<ScriptedResponse | string> = [
      { toolCalls: [{ name: "bash_readonly", arguments: { command: NETWORK_COMMAND } }] },
      "finished",
    ];
    await runSession(undefined, ["bash", "bash_readonly", "web_search"], responses, async (harness) => {
      await harness.run("check the network");
      const results = harness.toolResults();
      expect(results.map((result) => result.toolName)).toEqual(["bash_readonly"]);
      const [result] = results;
      expect(result?.isError).toBe(false);
      const text = JSON.stringify(result?.result);
      expect(text).toContain("this shell has no network access");
      expect(text).toContain("an outbound connection (network-outbound remote:*:1)");
      expect(text).toContain("Use `bash` or `web_search` for network access.");
      expect(text).not.toContain("web_fetch");
    });
  },
  20_000,
);
