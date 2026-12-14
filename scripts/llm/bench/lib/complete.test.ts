import { afterEach, describe, expect, test } from "bun:test";
import { complete, type Endpoint, warmup } from "./shared";

/**
 * A server answering one streamed chat completion with the chunks given, so the
 * parsing can be checked without a model. A `{ delayMs }` entry pauses before the
 * next chunk, which is what makes a timing assertion able to disagree.
 *
 * The request body the probe sent is captured too: what goes on the wire decides
 * whether an endpoint accepts the call at all.
 */
const servers: Array<{ stop: (force?: boolean) => Promise<void> }> = [];
let lastBody: Record<string, unknown> | undefined;

function streamingEndpoint(chunks: Array<string | { delayMs: number }>): Endpoint {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      lastBody = (await request.json()) as Record<string, unknown>;
      // Built inside the handler: an eagerly-started stream would run its delays
      // before the request arrives, so the timing would measure construction.
      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();
          for (const chunk of chunks) {
            if (typeof chunk !== "string") {
              await Bun.sleep(chunk.delayMs);
              continue;
            }
            controller.enqueue(encoder.encode(`data: ${chunk}\n`));
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  servers.push(server as unknown as { stop: (force?: boolean) => Promise<void> });
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test" };
}

const options = { thinking: "omit" as const, maxTokens: 8 };

afterEach(() => {
  for (const server of servers.splice(0)) void server.stop(true);
});

const delta = (piece: string) => JSON.stringify({ choices: [{ delta: { content: piece }, finish_reason: null }] });

const role = JSON.stringify({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] });

/** The OpenAI shape: prompt_tokens is the whole prompt, cached as a subset. */
const openaiUsage = (prompt: number, cached: number, completion: number) =>
  JSON.stringify({
    choices: [],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      prompt_tokens_details: { cached_tokens: cached },
    },
  });

/** The llama.cpp shape: `prompt_n` is what was read, `cache_n` what was reused. */
const llamaTimings = (read: number, cached: number, completion: number) =>
  JSON.stringify({
    choices: [],
    timings: {
      prompt_n: read,
      cache_n: cached,
      predicted_n: completion,
      prompt_per_second: 580,
      predicted_per_second: 49,
    },
  });

describe("complete, a non-streamed reply", () => {
  test("reads the reply and its counts from one JSON object", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "an answer" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 500, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 400 } },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    });
    servers.push(server as unknown as { stop: (force?: boolean) => Promise<void> });
    const endpoint: Endpoint = { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test" };

    const reply = await complete(endpoint, [{ role: "user", content: "x" }], {
      thinking: "omit",
      maxTokens: 8,
      body: { stream: false },
    });
    // The SSE reader would skip a JSON body entirely: no text and no counts, while the
    // record still looks like a normal run.
    expect(reply.text).toBe("an answer");
    expect(reply.promptTokens).toBe(500);
    expect(reply.readTokens).toBe(100);
    expect(reply.completionTokens).toBe(9);
    // Nothing is timed per phase in this reply, so the whole request is the first-token
    // figure.
    expect(reply.ttftMs).toBe(reply.wallMs);
    expect(reply.promptRate).toBeUndefined();
    expect(reply.decodeRate).toBeUndefined();
  });

  test("counts a prompt whose usage has no cached-token detail", async () => {
    // A server may omit `prompt_tokens_details`; subtracting an absent cache would make
    // the read count NaN, which renders as a dash rather than as the whole prompt.
    const usage = JSON.stringify({ choices: [], usage: { prompt_tokens: 700, completion_tokens: 2 } });
    const endpoint = streamingEndpoint([role, delta("hi"), usage, "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.promptTokens).toBe(700);
    expect(reply.readTokens).toBe(700);
    expect(reply.cachedTokens).toBeUndefined();
  });

  test("keeps the per-phase figures when the reply carries them", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "an answer" }, finish_reason: "stop" }],
            timings: {
              prompt_n: 40,
              cache_n: 79960,
              predicted_n: 4,
              prompt_ms: 100,
              predicted_ms: 50,
              prompt_per_second: 400,
              predicted_per_second: 80,
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    });
    servers.push(server as unknown as { stop: (force?: boolean) => Promise<void> });
    const endpoint: Endpoint = { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test" };

    const reply = await complete(endpoint, [{ role: "user", content: "x" }], {
      thinking: "omit",
      maxTokens: 8,
      body: { stream: false },
    });
    // A server that times its phases does so here too; assuming it does not loses the
    // figures the caller asked to measure.
    expect(reply.promptTokens).toBe(80000);
    expect(reply.readTokens).toBe(40);
    expect(reply.promptRate).toBe(400);
    expect(reply.decodeRate).toBe(80);
    expect(reply.ttftMs).toBe(100);
  });
});

describe("complete, the request it sends", () => {
  test("merges extra body fields last, over its own defaults", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await complete(endpoint, [{ role: "user", content: "x" }], {
      thinking: "high",
      maxTokens: 64,
      body: { top_k: 20, reasoning_effort: "low", temperature: 0.5 },
    });
    expect(lastBody?.top_k).toBe(20);
    // A field the caller names beats the one the level set.
    expect(lastBody?.reasoning_effort).toBe("low");
    expect(lastBody?.temperature).toBe(0.5);
    expect(lastBody?.max_tokens).toBe(64);
  });

  test("says nothing about thinking when no level was asked for", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await complete(endpoint, [{ role: "user", content: "x" }], { thinking: "omit", maxTokens: 8 });
    // `chat_template_kwargs` is not part of every server's schema, so a request carries
    // it only when a level was named.
    expect(lastBody).not.toHaveProperty("reasoning_effort");
    expect(lastBody).not.toHaveProperty("chat_template_kwargs");
  });

  test("names the level in both spellings when one was asked for", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await complete(endpoint, [{ role: "user", content: "x" }], { thinking: "high", maxTokens: 8 });
    expect(lastBody?.reasoning_effort).toBe("high");
    expect(lastBody?.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  test("none asks the server to suppress reasoning", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await complete(endpoint, [{ role: "user", content: "x" }], { thinking: "none", maxTokens: 8 });
    expect(lastBody?.reasoning_effort).toBe("none");
    expect(lastBody?.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  test("omits the reply cap rather than sending a sentinel", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await complete(endpoint, [{ role: "user", content: "x" }], { thinking: "omit", maxTokens: 0 });
    expect(lastBody).not.toHaveProperty("max_tokens");
  });

  test("sends the cap when one was given", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await complete(endpoint, [{ role: "user", content: "x" }], { thinking: "omit", maxTokens: 64 });
    expect(lastBody?.max_tokens).toBe(64);
  });
});

describe("warmup", () => {
  test("sends the caller's extra fields, as the samples will", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    await warmup(endpoint, "omit", { top_k: 7 });
    // A body-dependent server must fail on the warm-up, where the reason is visible,
    // rather than on the first sample.
    expect(lastBody?.top_k).toBe(7);
  });

  test("returns the failure instead of throwing", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 500 }) });
    servers.push(server as unknown as { stop: (force?: boolean) => Promise<void> });
    const endpoint: Endpoint = { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test" };
    expect(await warmup(endpoint, "omit")).toContain("HTTP 500");
  });
});

describe("complete, over the OpenAI usage shape", () => {
  test("subtracts cached tokens instead of counting them twice", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), openaiUsage(1000, 900, 5), "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.promptTokens).toBe(1000);
    expect(reply.cachedTokens).toBe(900);
    expect(reply.readTokens).toBe(100);
  });

  test("the whole prompt is the prompt count, not read plus cached", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), openaiUsage(80000, 79960, 4), "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.promptTokens).toBe(80000);
    expect(reply.readTokens).toBe(40);
  });
});

describe("complete, over the llama.cpp timings shape", () => {
  test("adds what was read to what was cached", async () => {
    // No `usage` block: only `timings` can produce these counts, so deleting the
    // `prompt_n` arithmetic leaves nothing to fall back on.
    const endpoint = streamingEndpoint([role, delta("hi"), llamaTimings(40, 79960, 4), "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.promptTokens).toBe(80000);
    expect(reply.readTokens).toBe(40);
    expect(reply.cachedTokens).toBe(79960);
    expect(reply.promptRate).toBe(580);
    expect(reply.decodeRate).toBe(49);
  });
});

describe("complete, reading the stream", () => {
  test("stops the clock at the first content, not the role delta", async () => {
    // The role delta arrives at once and the answer only after the gap, so a clock
    // that stops at the first chunk of any kind reports ~0 while one that waits for
    // output reports the gap. A second pause follows the answer, so the wall-time
    // fallback is distinguishable from the real reading: without it, dropping the
    // stop line would report wall time, which also exceeds half the gap.
    const gap = 240;
    const tail = 200;
    const endpoint = streamingEndpoint([role, { delayMs: gap }, delta("hi"), { delayMs: tail }, "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.text).toBe("hi");
    expect(reply.ttftMs).toBeGreaterThan(gap / 2);
    expect(reply.ttftMs).toBeLessThan(reply.wallMs - tail / 2);
  });

  test("counts a reasoning delta as output", async () => {
    const thought = JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" }, finish_reason: null }] });
    const endpoint = streamingEndpoint([role, thought, delta("answer"), "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.reasoning).toBe("thinking");
    expect(reply.text).toBe("answer");
  });

  test("keeps a final chunk that has no trailing newline", async () => {
    // The usage block arrives last, and a body that ends without a newline leaves it
    // in the buffer; dropping it would silently report no counts.
    const endpoint = streamingEndpoint([role, delta("hi"), openaiUsage(500, 0, 3)]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.promptTokens).toBe(500);
    expect(reply.completionTokens).toBe(3);
  });

  test("keeps the text of a final chunk that has no trailing newline", async () => {
    // The same cut can land on the answer itself, and a reply the model did write must
    // not be recorded as empty.
    const endpoint = streamingEndpoint([role, delta("the answer")]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.text).toBe("the answer");
  });

  test("treats an error reported mid-stream as a failure, not an empty reply", async () => {
    const error = JSON.stringify({ error: { message: "out of memory" } });
    const endpoint = streamingEndpoint([role, delta("partial"), error, "[DONE]"]);
    expect(complete(endpoint, [{ role: "user", content: "x" }], options)).rejects.toThrow(/out of memory/);
  });

  test("reports no counts when the server sends none", async () => {
    const endpoint = streamingEndpoint([role, delta("hi"), "[DONE]"]);
    const reply = await complete(endpoint, [{ role: "user", content: "x" }], options);
    expect(reply.promptTokens).toBeUndefined();
    expect(reply.readTokens).toBeUndefined();
    expect(reply.decodeRate).toBeUndefined();
  });

  test("a non-OK response is an error, not an empty reply", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("nope", { status: 500 }) });
    servers.push(server as unknown as { stop: (force?: boolean) => Promise<void> });
    const endpoint: Endpoint = { baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "test" };
    expect(complete(endpoint, [{ role: "user", content: "x" }], options)).rejects.toThrow(/HTTP 500/);
  });
});
