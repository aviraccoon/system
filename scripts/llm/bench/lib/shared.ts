/**
 * Talking to an OpenAI-compatible server, and reading the numbers it reports.
 *
 * A benchmark's value depends on the numbers being the server's own rather than a
 * wall clock around the request, so the timing fields are read from `timings`
 * (llama.cpp) and `usage` (the OpenAI shape), and only fall back to elapsed time when
 * a server reports neither.
 *
 * Importing has no side effects: no argv read, no exit.
 */

export interface Endpoint {
  /** Base URL with the trailing route, e.g. `http://127.0.0.1:8080/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
}

/**
 * What the server reports about the model it is serving, and nothing it does not.
 *
 * These are the facts that decide whether two runs can be compared: the same model
 * id at a different quantization, context or build is a different measurement. The
 * server publishes them, so they are read rather than repeated by hand; a field the
 * server does not report is absent from the record rather than guessed.
 */
export interface ServerInfo {
  /** Quantization label the server reports, e.g. `UD-IQ4_XS`. */
  quant?: string;
  /** Context the server was started with. */
  contextLength?: number;
  /** Context it actually fits in memory, which can be smaller than requested. */
  fittedContextLength?: number;
  /** The model's trained maximum, for judging how much of it is usable. */
  nativeContextLength?: number;
  /** Engine name and version, which changes throughput on its own. */
  build?: string;
  /** Parallel decode slots; they share one KV pool. */
  slots?: number;
}

/**
 * Ask the server what it is serving.
 *
 * `/v1/models` carries the per-model facts and `/props` the engine facts, so both are
 * read. A server that answers neither, or answers in a different shape, yields an
 * empty record: a run without this information is still a valid measurement, just a
 * less comparable one.
 */
export async function serverInfo(endpoint: Endpoint): Promise<ServerInfo> {
  const info: ServerInfo = {};
  const get = async (path: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const response = await fetch(`${endpoint.baseUrl}${path}`, {
        headers: endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {},
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return undefined;
      return (await response.json()) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  };

  const models = await get("/models");
  const entry =
    (models?.data as Array<Record<string, unknown>> | undefined)?.find(
      (candidate) => candidate.id === endpoint.model,
    ) ?? (models?.data as Array<Record<string, unknown>> | undefined)?.[0];

  const number = (value: unknown): number | undefined => (typeof value === "number" && value > 0 ? value : undefined);
  const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

  info.quant = text(entry?.quant);
  info.contextLength = number(entry?.context_length);
  info.fittedContextLength = number(entry?.vram_fit_context_length) ?? number(entry?.max_context_length);
  info.nativeContextLength = number(entry?.native_context_length);

  const props = await get("/props");
  info.build = text(props?.build_info);
  info.slots = number(props?.total_slots);

  // Strip absent keys so a record never serializes a field it has no value for.
  return Object.fromEntries(Object.entries(info).filter(([, value]) => value !== undefined)) as ServerInfo;
}

/** An endpoint from an explicit base URL and key. */
export function resolveEndpoint(
  model: string,
  options: { baseUrl?: string; apiKey?: string; envKey?: string } = {},
): Endpoint {
  if (!options.baseUrl) {
    throw new Error(`No base URL. Pass --base-url, e.g. http://127.0.0.1:8080/v1.`);
  }
  return {
    baseUrl: options.baseUrl.replace(/\/+$/, ""),
    model,
    apiKey: options.apiKey ?? options.envKey,
  };
}

export interface Completion {
  text: string;
  reasoning: string;
  /** The whole prompt: what the server read plus what it reused from cache. */
  promptTokens?: number;
  /** Of those, how many the server reused from its cache instead of reading. */
  cachedTokens?: number;
  /** The part the server read, i.e. prompt tokens minus cached. */
  readTokens?: number;
  promptMs?: number;
  /** The server's own read rate over the uncached portion, when reported. */
  promptRate?: number;
  completionTokens?: number;
  completionMs?: number;
  /** Output tokens per second over decode only, not the whole request. */
  decodeRate?: number;
  /** Time from request to the first token of output, measured on the stream. */
  ttftMs: number;
  finishReason?: string;
  /** Wall time for the whole request, always present. */
  wallMs: number;
}

export type Message = { role: "system" | "user" | "assistant"; content: string };

export interface CompleteOptions {
  /** Reply cap. `0` omits it, letting the model stop on its own. */
  maxTokens?: number;
  temperature?: number;
  /**
   * Which thinking level the request asks for, or `omit` to send no reasoning fields.
   *
   * Sugar for the two body fields a level needs. Anything a particular server wants
   * instead goes in `body`, which is merged last and wins.
   */
  thinking: ThinkingLevel;
  /**
   * Extra request-body fields, merged last so they override everything this function
   * sets, including `stream` and `max_tokens`.
   *
   * A server's reasoning switch is not standardized, so a caller states the field its
   * own server honours rather than picking from a vocabulary. `stream: false` is
   * answered as one JSON object: the reply and its counts are read, but nothing is timed
   * per phase, so `ttftMs` is the whole request and the phase rates are absent.
   */
  body?: Record<string, unknown>;
  timeoutMs?: number;
}

interface TokenCounts {
  promptTokens?: number;
  readTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  promptMs?: number;
  completionMs?: number;
  promptRate?: number;
  decodeRate?: number;
}

/**
 * Token counts and phase rates from the two shapes a server reports them in.
 *
 * llama.cpp's `timings` gives `prompt_n` as what the engine read and `cache_n` as what
 * it reused, so the prompt is their sum. The OpenAI `usage` block reports
 * `prompt_tokens` as the whole prompt with the cached part as a subset, so subtracting
 * is the equivalent there; adding would count the cached prefix twice. The two shapes
 * are read in one place because that subtraction has already been the site of a bug.
 */
function tokenCounts(timings: Record<string, number>, usage: StreamChunk["usage"]): TokenCounts {
  const cachedTokens = timings.cache_n ?? usage?.prompt_tokens_details?.cached_tokens;
  const readTokens =
    timings.prompt_n ??
    (usage?.prompt_tokens !== undefined && cachedTokens !== undefined
      ? usage.prompt_tokens - cachedTokens
      : usage?.prompt_tokens);
  const promptTokens =
    timings.prompt_n !== undefined
      ? cachedTokens === undefined
        ? timings.prompt_n
        : timings.prompt_n + cachedTokens
      : usage?.prompt_tokens;
  const completionTokens = timings.predicted_n ?? usage?.completion_tokens;
  const promptMs = timings.prompt_ms;
  const completionMs = timings.predicted_ms;

  return {
    promptTokens,
    readTokens,
    cachedTokens,
    completionTokens,
    promptMs,
    completionMs,
    // The reported rate covers only what was read, which is the honest denominator.
    promptRate: timings.prompt_per_second ?? (promptMs && readTokens ? readTokens / (promptMs / 1000) : undefined),
    decodeRate:
      timings.predicted_per_second ??
      (completionMs && completionTokens ? completionTokens / (completionMs / 1000) : undefined),
  };
}

/** A reply that arrived as one JSON object rather than as a stream. */
function fromJson(
  data: {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string }; finish_reason?: string }>;
    usage?: StreamChunk["usage"];
    timings?: Record<string, number>;
  },
  wallMs: number,
): Completion {
  const choice = data.choices?.[0];
  return {
    text: choice?.message?.content ?? "",
    reasoning: choice?.message?.reasoning_content ?? "",
    ...tokenCounts(data.timings ?? {}, data.usage),
    // The reply arrives whole, so unless the server timed its prompt the first token was
    // not timed separately.
    ttftMs: data.timings?.prompt_ms ?? wallMs,
    finishReason: choice?.finish_reason,
    wallMs,
  };
}

/**
 * A thinking level to request, or `omit` to send no reasoning field.
 *
 * The field that carries a level is not part of every server's schema, so `omit` sends
 * none and the caller asks for one only against a server that takes it.
 */
export type ThinkingLevel = "omit" | "none" | "low" | "medium" | "high" | "xhigh";

/** Read `--thinking` into a level, refusing a value the vocabulary does not hold. */
export function thinkingFlag(value: unknown): ThinkingLevel {
  const raw = typeof value === "string" && value.trim() ? value.trim() : "omit";
  const allowed: ThinkingLevel[] = ["omit", "none", "low", "medium", "high", "xhigh"];
  if (!allowed.includes(raw as ThinkingLevel)) {
    throw new Error(`--thinking ${raw} is not one of ${allowed.join(", ")}`);
  }
  return raw as ThinkingLevel;
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: string; reasoning_content?: string };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  /** llama.cpp reports per-request engine timings; other servers omit it. */
  timings?: Record<string, number>;
  /** A server can answer 200 and then report a failure mid-body. */
  error?: { message?: string } | string;
}

/**
 * One completion, streamed, so time to first token is measurable on any server.
 *
 * Time to first token is not part of the OpenAI schema for a non-streamed reply,
 * and the engine timings block that does report it is llama.cpp-specific and can be
 * dropped by a proxy. A stream gives TTFT portably: the clock stops at the first
 * chunk carrying output. The first chunk is not output in practice: both llama.cpp and
 * the OpenAI SDKs open with a `{"role":"assistant"}` delta, so the wait has to end on
 * content or reasoning, not on any chunk.
 *
 * `maxTokens: 0` omits the cap rather than sending one, which is the portable way to
 * say "as long as the model wants": servers disagree on the sentinel (`-1` on
 * llama.cpp, absent elsewhere) but all agree on an absent field.
 *
 * `thinking` is absent unless a level was named, so a server that takes none of these
 * fields is never sent one. An effort level is passed through as given, so a model that
 * rejects the level it was not trained with is seen rejecting it.
 */
export async function complete(endpoint: Endpoint, messages: Message[], options: CompleteOptions): Promise<Completion> {
  const body: Record<string, unknown> = {
    model: endpoint.model,
    messages,
    temperature: options.temperature ?? 0,
    stream: true,
    // Token counts arrive in a final chunk with no choices; without this they are absent.
    stream_options: { include_usage: true },
  };
  if (options.maxTokens !== 0) body.max_tokens = options.maxTokens ?? 256;
  if (options.thinking !== "omit") {
    body.reasoning_effort = options.thinking;
    body.chat_template_kwargs = { enable_thinking: options.thinking !== "none" };
  }
  // Last, so a caller's own fields win over every default above.
  Object.assign(body, options.body ?? {});

  const started = performance.now();
  const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 900_000),
  });
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status} from ${endpoint.baseUrl}: ${detail.slice(0, 300)}`);
  }

  // A server answers a `stream: false` request with one JSON object, which the SSE
  // reader below would skip entirely: no text, no counts, and a record that looks
  // normal. A caller who asks for that gets a reply rather than silence.
  if (body.stream === false) return fromJson(await response.json(), performance.now() - started);

  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let pending = "";
  let text = "";
  let reasoning = "";
  let finishReason: string | undefined;
  let usage: StreamChunk["usage"];
  let timings: Record<string, number> = {};
  let ttftMs: number | undefined;

  /**
   * What one event contributes. The loop and the tail share it, because a body can end
   * on a complete event that never got its newline, and that event can carry text and a
   * finish reason as well as counts.
   */
  const apply = (payload: string): void => {
    if (payload === "[DONE]") return;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      // A partial line is not a chunk.
      return;
    }
    // A failure mid-stream would otherwise read as an empty reply.
    if (chunk.error !== undefined) {
      const message = typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "stream error");
      throw new Error(`stream error: ${message}`);
    }
    if (chunk.usage) usage = chunk.usage;
    if (chunk.timings) timings = chunk.timings;

    const choice = chunk.choices?.[0];
    if (!choice) return;
    const piece = choice.delta?.content ?? "";
    const thought = choice.delta?.reasoning_content ?? "";
    if (piece) text += piece;
    if (thought) reasoning += thought;
    // The clock stops at the first output token, not at the opening role delta.
    if (ttftMs === undefined && (piece !== "" || thought !== "")) ttftMs = performance.now() - started;
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });

    // A chunk is one `data: {...}` line; anything before the first newline is partial.
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
      if (!line.startsWith("data:")) continue;
      apply(line.slice(5).trim());
    }
  }
  // A body that ends without a trailing newline leaves its last event in `pending`.
  const tail = pending.trim();
  if (tail.startsWith("data:")) apply(tail.slice(5).trim());

  const wallMs = performance.now() - started;
  return {
    text,
    reasoning,
    ...tokenCounts(timings, usage),
    // No output at all is a real outcome (a length stop mid-reasoning); wall time is then
    // the only honest figure, and a zero would read as an instant reply.
    ttftMs: ttftMs ?? wallMs,
    finishReason,
    wallMs,
  };
}

/** Deterministic PRNG so a seed reproduces a prompt exactly. */
export function makeRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

/** Pick from a list with a seeded generator. */
export function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

/**
 * One throwaway request, so the first measured sample is not paying for start-up.
 *
 * The first request after a load compiles pipelines, faults weights in and sizes
 * buffers, so both phase rates move until that settles and whichever sample runs first
 * carries it. It sends the same body the samples will, so a server that needs those
 * fields fails here where the reason is visible rather than on the first sample. The
 * reply is discarded, and a failure is returned rather than thrown so a probe can still
 * run against a server that rejects the warm-up.
 */
export async function warmup(
  endpoint: Endpoint,
  thinking: ThinkingLevel,
  body?: Record<string, unknown>,
): Promise<string | undefined> {
  try {
    await complete(endpoint, [{ role: "user", content: "Reply with the word ready." }], {
      maxTokens: 8,
      temperature: 0,
      thinking,
      body,
    });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
