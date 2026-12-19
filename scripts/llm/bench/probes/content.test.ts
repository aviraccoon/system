import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PROBE = join(import.meta.dir, "..", "probes", "content.ts");

interface StubOptions {
  failAfter?: number;
  failFirst?: boolean;
  finishReason?: string;
  sampleRates?: number[];
}

interface RequestBody {
  messages?: Array<{ content?: string }>;
  max_tokens?: number;
  top_p?: number;
  [key: string]: unknown;
}

/**
 * Runs the probe against a local SSE server, capturing request bodies and optionally
 * failing the first request or everything after a limit.
 */
async function runProbe(
  args: string[],
  options: StubOptions = {},
): Promise<{ code: number; stdout: string; stderr: string; bodies: RequestBody[] }> {
  let seen = 0;
  const bodies: RequestBody[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return Response.json({ data: [] });
      }
      const body = (await request.json()) as RequestBody;
      bodies.push(body);
      seen++;
      if (options.failFirst === true && seen === 1) return new Response("boom", { status: 500 });
      if (options.failAfter !== undefined && seen > options.failAfter) {
        return new Response("boom", { status: 500 });
      }
      const finishReason = options.finishReason ?? "stop";
      const predictedPerSecond = options.sampleRates?.[seen - 2] ?? 20;
      const timings = {
        prompt_n: 10,
        cache_n: 0,
        prompt_ms: 100,
        predicted_n: 3,
        predicted_ms: 150,
        prompt_per_second: 100,
        predicted_per_second: predictedPerSecond,
      };
      const chunks = [
        `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] })}\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "a short answer" }, finish_reason: finishReason }] })}\n`,
        `data: ${JSON.stringify({
          choices: [],
          timings,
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
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr, bodies };
  } finally {
    await server.stop(true);
  }
}

interface ContentRecord {
  results: Array<{
    category: string;
    task: string;
    promptTokens?: number;
    readTokens?: number;
    cachedTokens?: number;
    totalTokens?: number;
    prefillRate?: number;
    decodeRate?: number;
    stoppedAtBudget: boolean;
  }>;
  tasks: Array<{ category: string; task: string; prompt: string }>;
  repeats: number;
  maxTokens: number;
  note?: string;
  body?: Record<string, unknown>;
  warmupFailure?: string;
  failure?: string;
}

describe("content probe, end to end", () => {
  test("records each category with distinct prompts and its decode rates", async () => {
    const { code, stdout, stderr, bodies } = await runProbe([
      "--json",
      "--max-tokens",
      "320",
      "--note",
      "kv=f16",
      "--body",
      '{"top_p": 0.9}',
    ]);
    expect(code).toBe(0);
    expect(stderr).toContain("cap 320 tokens");
    const record = JSON.parse(stdout) as ContentRecord;
    expect(record.results.map((sample) => sample.category)).toEqual([
      "code",
      "code",
      "table",
      "table",
      "prose",
      "prose",
    ]);
    expect(record.tasks).toHaveLength(6);
    expect(record.repeats).toBe(2);
    expect(record.maxTokens).toBe(320);
    expect(record.note).toBe("kv=f16");
    expect(record.body).toEqual({ top_p: 0.9 });
    expect(record.warmupFailure).toBeUndefined();
    expect(record.failure).toBeUndefined();
    expect(record.results[0]).toMatchObject({
      category: "code",
      task: "lru-cache",
      promptTokens: 10,
      readTokens: 10,
      cachedTokens: 0,
      totalTokens: 13,
      prefillRate: 100,
      decodeRate: 20,
      stoppedAtBudget: false,
    });
    expect(bodies).toHaveLength(7);
    const prompts = bodies.slice(1).map((body) => body.messages?.[0]?.content);
    expect(new Set(prompts).size).toBe(6);
    for (const body of bodies.slice(1)) {
      expect(body.max_tokens).toBe(320);
      expect(body.top_p).toBe(0.9);
    }
  });

  test("omits max_tokens when --max-tokens is zero and marks length stops", async () => {
    const { code, stdout, stderr, bodies } = await runProbe(["--json", "--repeats", "1", "--max-tokens", "0"], {
      finishReason: "length",
    });
    expect(code).toBe(0);
    expect(stderr).toContain("no reply cap");
    const record = JSON.parse(stdout) as ContentRecord;
    expect(record.maxTokens).toBe(0);
    expect(record.results).toHaveLength(3);
    expect(record.results.every((sample) => sample.stoppedAtBudget)).toBe(true);
    expect(stderr).toContain("(hit budget)");
    for (const body of bodies.slice(1)) expect(body.max_tokens).toBeUndefined();
  });

  test("records a failed warm-up and still runs the samples", async () => {
    const { code, stdout, stderr } = await runProbe(["--json", "--repeats", "1"], { failFirst: true });
    expect(code).toBe(0);
    expect(stderr).toContain("warm-up   failed");
    expect(stderr).toContain("HTTP 500");
    const record = JSON.parse(stdout) as ContentRecord;
    expect(record.warmupFailure).toContain("HTTP 500");
    expect(record.results).toHaveLength(3);
  });

  test("stops on a failed sample and names its category and task", async () => {
    const { code, stdout } = await runProbe(["--json", "--repeats", "2"], { failAfter: 3 });
    expect(code).toBe(0);
    const record = JSON.parse(stdout) as ContentRecord;
    expect(record.results).toHaveLength(2);
    expect(record.failure).toContain("table/countries");
    expect(record.failure).toContain("HTTP 500");
  });

  test("refuses repeat counts outside the prompt list", async () => {
    for (const repeats of ["0", "2.5", "4"]) {
      const { code, stdout } = await runProbe(["--json", "--repeats", repeats]);
      expect(code).not.toBe(0);
      expect(stdout).not.toContain('"results"');
    }
  });

  test("refuses a max-tokens value that is not a non-negative whole number", async () => {
    for (const args of [["--max-tokens", "2.5"], ["--max-tokens=-1"]]) {
      const { code, stdout } = await runProbe(["--json", ...args]);
      expect(code).not.toBe(0);
      expect(stdout).not.toContain('"results"');
    }
  });

  test("prints the per-category table and decode summary", async () => {
    const { code, stdout } = await runProbe(["--repeats", "2"], {
      finishReason: "length",
      sampleRates: [10, 30, 40, 50, 60, 70],
    });
    expect(code).toBe(0);
    expect(stdout).toContain("content mix");
    expect(stdout).toContain("cap 400 tokens");
    expect(stdout).toContain("(hit budget)");
    expect(stdout).toContain("code: 20.0 t/s");
    expect(stdout).toContain("table: 45.0 t/s");
    expect(stdout).toContain("prose: 65.0 t/s");
    const row = stdout.split("\n").find((line) => /^\s+code\s+lru-cache\s+10\s+/.test(line));
    expect(row).toBeDefined();
    expect(row).toMatch(/\bcode\s+lru-cache\s+10\s+10\s+0\s+\d+\.\d{2}\s+100\.0\s+10\.0\s+yes/);
  });
});
