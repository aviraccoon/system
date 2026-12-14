import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PROBE = join(import.meta.dir, "..", "probes", "turns.ts");

/**
 * Runs a probe as a subprocess against a local server that answers the first request
 * and fails the second, so the partial-record path is exercised end to end.
 */
async function runProbe(args: string[], failAfter: number): Promise<{ code: number; out: string }> {
  let seen = 0;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      seen++;
      if (seen > failAfter) return new Response("boom", { status: 500 });
      const chunks = [
        `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] })}\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "a short answer" }, finish_reason: null }] })}\n`,
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } },
        })}\n`,
        "data: [DONE]\n",
      ].join("");
      return new Response(chunks, { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  try {
    const proc = Bun.spawn(
      ["bun", PROBE, "test-model", "--base-url", `http://127.0.0.1:${server.port}/v1`, "--thinking", "none", ...args],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    return { code, out };
  } finally {
    await server.stop(true);
  }
}

describe("turns probe, end to end", () => {
  test("records the turns it took and names the one that failed", async () => {
    // The first request is the warm-up, so three answered requests are two turns.
    const { code, out } = await runProbe(["--json", "--turns", "4"], 3);
    expect(code).toBe(0);
    const record = JSON.parse(out) as {
      results: Array<{ turn: number }>;
      failure?: string;
    };
    // Two turns answered, the third refused, and the record keeps what ran.
    expect(record.results).toHaveLength(2);
    expect(record.failure).toContain("turn 3");
    expect(record.failure).toContain("HTTP 500");
  });

  test("refuses a turn count below one instead of printing an empty table", async () => {
    const { code, out } = await runProbe(["--json", "--turns", "0"], 4);
    expect(code).not.toBe(0);
    expect(out).not.toContain('"results"');
  });

  test("refuses a turn count that is not a whole number", async () => {
    const { code, out } = await runProbe(["--json", "--turns", "2.5"], 4);
    expect(code).not.toBe(0);
    expect(out).not.toContain('"results"');
  });

  test("refuses a turn count past the task list instead of trimming it", async () => {
    const { code, out } = await runProbe(["--json", "--turns", "999"], 4);
    expect(code).not.toBe(0);
    expect(out).not.toContain('"results"');
  });
});
