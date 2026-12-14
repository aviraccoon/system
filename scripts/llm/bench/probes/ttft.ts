/**
 * Time to first token, and prompt throughput, by prompt size.
 *
 * These are the two numbers that decide how a session starts. A reuse of a warm
 * prefix answers from a checkpoint in a fraction of a second; a prompt the server
 * has not seen costs the whole read. Measuring only one of them and quoting it as
 * "TTFT" is how a slow cold read gets reported as a fast one.
 *
 * Every sample uses a freshly generated prompt, because a server that caches
 * prompt prefixes will otherwise answer a repeat from cache and report a speed no
 * real request reaches.
 *
 * Usage:
 *   bun scripts/llm/bench/probes/ttft.ts <model> [--lengths 500,2000,8000]
 *   bun scripts/llm/bench/probes/ttft.ts <model> --base-url http://127.0.0.1:8080/v1
 */

import type { CliSpec } from "../../../../config/shared/cli";
import { bodyFlag, COMMON_FLAGS, listFlag, noteFlag, numberFlag, parseModelArg } from "../lib/flags.js";
import { num, seconds, table } from "../lib/format.js";
import { machineInfo } from "../lib/host.js";
import {
  complete,
  type Endpoint,
  makeRng,
  pick,
  resolveEndpoint,
  serverInfo,
  thinkingFlag,
  warmup,
} from "../lib/shared.js";

const SPEC: CliSpec = {
  name: "bench-ttft",
  summary: "measure time to first token and prompt throughput by prompt size",
  usage: "bun scripts/llm/bench/probes/ttft.ts <model> [flags]",
  args: "<model>",
  arity: { min: 1, max: 1 },
  flags: [
    ...COMMON_FLAGS,
    {
      key: "lengths",
      type: "string",
      usage: "--lengths <list>",
      help: "prompt sizes in words, comma-separated (default 500,2000,8000)",
    },
    {
      key: "repeats",
      type: "string",
      usage: "--repeats <n>",
      help: "fresh prompts per size (default 2); the spread is shown",
    },
    { key: "seed", type: "string", usage: "--seed <n>", help: "fixture seed (default 20261213)" },
  ],
};

/**
 * Filler with no repeated run long enough to match a previous sample.
 *
 * Two traps make a sample measure a cache hit instead of a read. A small
 * vocabulary in a seeded stream repeats short sequences by chance, and a shorter
 * prompt drawn from the same stream is a literal prefix of a longer one. Pairing
 * each word with a unique index removes the first; seeding per length removes the
 * second.
 */
function filler(words: number, seed: number): string {
  const rng = makeRng(seed);
  const out: string[] = [];
  for (let index = 0; index < words; index++) {
    out.push(`${pick(rng, VOCAB)}${index}`);
  }
  return out.join(" ");
}
const VOCAB = [
  "harbor",
  "lantern",
  "quartz",
  "meadow",
  "compass",
  "willow",
  "granite",
  "thicket",
  "cistern",
  "bellows",
  "cobble",
  "ferry",
  "bramble",
  "kettle",
  "mantle",
  "orchard",
  "paddock",
  "quiver",
  "rafter",
  "saddle",
  "timber",
  "urn",
  "vellum",
  "wicker",
  "yarrow",
  "zephyr",
  "anvil",
  "beacon",
  "cinder",
  "dovetail",
  "ember",
  "furrow",
] as const;

interface Sample {
  words: number;
  tokens?: number;
  ttftMs?: number;
  promptRate?: number;
  cached?: number;
  wallMs: number;
}

const { model, values } = parseModelArg(SPEC);
const endpoint: Endpoint = resolveEndpoint(model, {
  baseUrl: values["base-url"] as string | undefined,
  apiKey: values["api-key"] as string | undefined,
});
const thinking = thinkingFlag(values.thinking);
const note = noteFlag(values.note);
const body = bodyFlag(values.body);
const json = values.json === true;
const notes = json ? process.stderr : process.stdout;
const repeats = Math.max(1, numberFlag(values.repeats as string | undefined, 2));
const lengths = listFlag(values.lengths as string | undefined, [500, 2000, 8000]);
const seed = numberFlag(values.seed as string | undefined, 20261213);

notes.write(`\ntime to first token\n`);
notes.write(`  endpoint  ${endpoint.baseUrl}\n`);
notes.write(`  model     ${endpoint.model}\n`);
notes.write(`  settings  ${repeats} fresh prompt(s) per size, thinking ${thinking}\n\n`);

const warmupError = await warmup(endpoint, thinking, body);
if (warmupError) notes.write(`  warm-up   failed (${warmupError}); the first sample carries start-up cost\n\n`);

const samples: Sample[] = [];
let failure: string | undefined;

for (const [index, words] of lengths.entries()) {
  for (let repeat = 0; repeat < repeats; repeat++) {
    // Seeded by length and repeat, so no sample shares a prefix with another: a
    // shorter prompt from the same stream would be a literal prefix of a longer
    // one and measure a cache hit.
    const prompt = filler(words, seed + index * 104_729 + repeat * 7_919 + words * 6_007);
    // A failed request ends the sweep, not the record: a long sample can outlast any
    // timeout, and the samples already taken are the measurement.
    let reply: Awaited<ReturnType<typeof complete>>;
    try {
      reply = await complete(
        endpoint,
        [{ role: "user", content: `${prompt}\n\nReply with the single word "ready".` }],
        // A few tokens reach the first-token boundary; more would measure decode.
        { maxTokens: 8, thinking, temperature: 0, body },
      );
    } catch (error) {
      failure = `${words} words: ${error instanceof Error ? error.message : String(error)}`;
      notes.write(`  ${failure}\n`);
      break;
    }
    samples.push({
      words,
      tokens: reply.promptTokens,
      ttftMs: reply.ttftMs,
      promptRate: reply.promptRate,
      cached: reply.cachedTokens,
      wallMs: reply.wallMs,
    });
    const shown = seconds(reply.ttftMs);
    notes.write(`  ${words} words: ${num(reply.promptTokens, 0)} tok, ${shown}\n`);
  }
  if (failure) break;
}

const mean = (xs: number[]): number | undefined =>
  xs.length === 0 ? undefined : xs.reduce((sum, value) => sum + value, 0) / xs.length;
const spread = (xs: number[]): string => {
  if (xs.length < 2) return "-";
  const low = Math.min(...xs);
  const high = Math.max(...xs);
  return `${(((high - low) / Math.max(1, mean(xs) ?? 1)) * 100).toFixed(0)}%`;
};

const rows = lengths.map((words) => {
  const group = samples.filter((sample) => sample.words === words);
  const ttfts = group.map((sample) => sample.ttftMs).filter((value): value is number => value !== undefined);
  const rates = group.map((sample) => sample.promptRate).filter((value): value is number => value !== undefined);
  return [
    String(words),
    num(mean(group.flatMap((sample) => (sample.tokens === undefined ? [] : [sample.tokens]))), 0),
    seconds(mean(ttfts)),
    spread(ttfts),
    num(mean(rates)),
  ];
});

if (json) {
  process.stdout.write(
    `${JSON.stringify(
      {
        machine: machineInfo(),
        server: await serverInfo(endpoint),
        model,
        thinking,
        ...(note !== undefined && { note }),
        ...(body !== undefined && { body }),
        lengths,
        repeats,
        seed,
        samples,
        ...(warmupError !== undefined && { warmupFailure: warmupError }),
        ...(failure !== undefined && { failure }),
      },
      null,
      2,
    )}\n`,
  );
} else {
  process.stdout.write(`\n${table(["words", "tokens", "ttft s", "spread", "prefill t/s"], rows)}\n\n`);
  const cached = samples.filter((sample) => sample.cached !== undefined && sample.cached > 0).length;
  if (cached > 0) {
    process.stdout.write(`  ${cached}/${samples.length} samples were served from cache and understate TTFT.\n`);
  }
  if (failure === undefined && samples.length > 0 && samples.every((sample) => sample.promptRate === undefined)) {
    // Two reasons yield no rate, and they need different fixes, so name which one.
    process.stdout.write(
      body?.stream === false
        ? "  The reply was not streamed, so no prompt timing was read; drop `stream` from --body.\n"
        : "  The server reports no prompt timing; the prefill column is a dash.\n",
    );
  }
}
