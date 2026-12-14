import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PROBE = join(import.meta.dir, "..", "probes", "ttft.ts");

/** Runs the probe in table mode against a server that reports no per-phase timings. */
async function runProbe(extra: string[]): Promise<{ code: number; out: string }> {
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "ready" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 40, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } },
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
  });
  try {
    const proc = Bun.spawn(
      [
        "bun",
        PROBE,
        "test-model",
        "--base-url",
        `http://127.0.0.1:${server.port}/v1`,
        "--lengths",
        "20",
        "--repeats",
        "1",
        ...extra,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: out + err };
  } finally {
    await server.stop(true);
  }
}

describe("ttft probe, when no rate is recorded", () => {
  test("names the server when a streamed reply reported no timing", async () => {
    const { code, out } = await runProbe([]);
    expect(code).toBe(0);
    expect(out).toContain("The server reports no prompt timing");
  });

  test("names the flag when the caller turned streaming off", async () => {
    // Two causes need two fixes: a proxy stripping timings is not the same problem as a
    // `--body` that stopped the reply being streamed.
    const { code, out } = await runProbe(["--body", '{"stream": false}']);
    expect(code).toBe(0);
    expect(out).toContain("The reply was not streamed");
    expect(out).not.toContain("The server reports no prompt timing");
  });
});
