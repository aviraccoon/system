/**
 * How speed changes as one conversation grows.
 *
 * A session that starts fast and slows as context accumulates is the complaint
 * this measures. Each turn appends a different task, so the context grows the way
 * a real session grows, and every turn reports its own prompt size, TTFT and
 * decode rate, which is enough to see a trend without scoring anything.
 *
 * The tasks are deliberately varied rather than repetitive: a repeated prompt is
 * served by the ngram drafter at several times the speed of fresh text, which
 * would read as "no degradation" in a session that never has repeats.
 *
 * Usage:
 *   bun scripts/llm/bench/probes/turns.ts <model> [--turns 12]
 *   bun scripts/llm/bench/probes/turns.ts <model> --base-url http://127.0.0.1:8080/v1
 */

import type { CliSpec } from "../../../../config/shared/cli";
import { bodyFlag, COMMON_FLAGS, noteFlag, numberFlag, parseModelArg } from "../lib/flags.js";
import { num, table } from "../lib/format.js";
import { type MemoryReading, machineInfo, memoryReading } from "../lib/host.js";
import { complete, type Endpoint, resolveEndpoint, serverInfo, thinkingFlag, warmup } from "../lib/shared.js";

const SPEC: CliSpec = {
  name: "bench-turns",
  summary: "measure TTFT and decode rate as one conversation grows",
  usage: "bun scripts/llm/bench/probes/turns.ts <model> [flags]",
  args: "<model>",
  arity: { min: 1, max: 1 },
  flags: [
    ...COMMON_FLAGS,
    { key: "turns", type: "string", usage: "--turns <n>", help: "turns to run (default 12)" },
    {
      key: "max-tokens",
      type: "string",
      usage: "--max-tokens <n>",
      help: "reply cap per turn (default 512; 0 omits it, so the model stops on its own)",
    },
  ],
};

/**
 * Tasks whose natural answer is long, one per turn.
 *
 * Each asks for prose an expert would spend a page on, so the model generates several
 * thousand tokens without being told a length. Nothing here inspects the output: the
 * only facts reported are how much was written and how fast. They are unrelated to
 * each other so no turn can be answered from the previous one, which keeps the
 * drafter's acceptance rate realistic rather than flattered by repetition.
 */
const TASKS = [
  "Write a detailed guide to designing a relational schema for a multi-tenant application, covering isolation strategies, indexing, migration ordering, and the failure modes of each choice.",
  "Explain how a modern operating system schedules threads: cover run queues, priority inversion, wakeup preemption, and how a scheduler avoids starvation, with the tradeoffs of each policy.",
  "Write a thorough walkthrough of implementing a binary search tree with deletion: the three cases, why the two-child case needs a successor, and where implementations usually go wrong.",
  "Describe the full lifecycle of an HTTP request from a browser address bar to a rendered page, covering DNS, connection setup, TLS, caching layers, and what each step can fail on.",
  "Write a long explanation of how garbage collectors work: tracing versus reference counting, generational collection, write barriers, and the pause-time tradeoffs a runtime designer faces.",
  "Give a detailed account of how a distributed system reaches consensus, walking through leader election, log replication, commit rules, and the failure cases that motivated each rule.",
  "Write an extensive guide to profiling a slow program: sampling versus instrumentation, flame graphs, I/O and lock contention, and how to tell a CPU problem from a memory one.",
  "Explain database transaction isolation in depth: the anomalies each level permits, how implementations achieve them, and why serializable is expensive.",
  "Write a thorough explanation of how TLS actually secures a connection: key exchange, certificates, forward secrecy, and what each part does not protect against.",
  "Describe how a compiler turns source into machine code, covering lexing, parsing, type checking, intermediate representations, and optimization passes, with the tradeoffs at each stage.",
  "Write a long account of how to design a rate limiter: token bucket versus leaky bucket versus sliding window, where each breaks under load, and how to make one distributed.",
  "Explain memory hierarchy and cache behavior in depth: why caches work, associativity, write policies, prefetching, and how to write code that respects the hierarchy.",
  "Write a detailed guide to debugging a memory leak in a long-running service: heap snapshots, allocation tracking, reference cycles, and how to prove a fix.",
  "Describe how a modern CPU executes instructions out of order: reorder buffers, register renaming, branch prediction, and the memory-ordering guarantees that survive it.",
  "Write an extensive explanation of how to design an event-driven architecture: delivery guarantees, ordering, idempotency, backpressure, and the operational cost of each choice.",
  "Explain how cryptographic hashing and signing differ, what each guarantees, how length extension and collision attacks work, and where each is misapplied in practice.",
];

interface Turn {
  turn: number;
  /** The whole prompt, including the part the server reused from cache. */
  promptTokens?: number;
  /** The part it had to read, which is what the wait was spent on. */
  readTokens?: number;
  /** The part it served from cache instead of reading. */
  cachedTokens?: number;
  totalTokens?: number;
  ttftMs: number;
  /** Read tokens per second, i.e. prefill over the uncached part only. */
  prefillRate?: number;
  decodeRate?: number;
  /** True when the reply stopped at the budget, so its length was not the model's choice. */
  stoppedAtBudget: boolean;
  /** Memory pressure around this turn. Absent where the platform cannot report it. */
  memory?: MemoryReading;
}

const { model, values } = parseModelArg(SPEC);
const endpoint: Endpoint = resolveEndpoint(model, {
  baseUrl: values["base-url"] as string | undefined,
  apiKey: values["api-key"] as string | undefined,
});
const json = values.json === true;
const notes = json ? process.stderr : process.stdout;
const thinking = thinkingFlag(values.thinking);
const note = noteFlag(values.note);
const body = bodyFlag(values.body);
const requestedTurns = numberFlag(values.turns as string | undefined, 12);
if (requestedTurns < 1 || !Number.isInteger(requestedTurns)) {
  throw new Error(`--turns ${requestedTurns} is not a turn count; give a whole number of at least one`);
}
if (requestedTurns > TASKS.length) {
  throw new Error(`--turns ${requestedTurns} is more than the ${TASKS.length} tasks; lower it or add a task`);
}
const turns = requestedTurns;
// A short cap measures the first few tokens, which run slow while kernels warm up,
// so the default has headroom for a real generation. 0 means no cap at all.
const maxTokens = numberFlag(values["max-tokens"] as string | undefined, 512);

notes.write(`\nturn growth\n`);
notes.write(`  endpoint  ${endpoint.baseUrl}\n`);
notes.write(`  model     ${endpoint.model}\n`);
notes.write(`  settings  ${turns} turns of unrelated tasks, thinking ${thinking}, `);
notes.write(maxTokens === 0 ? "no reply cap\n\n" : `cap ${maxTokens} tokens\n\n`);

const warmupError = await warmup(endpoint, thinking, body);
if (warmupError) notes.write(`  warm-up   failed (${warmupError}); the first turn carries start-up cost\n\n`);

const history: Array<{ role: "user" | "assistant"; content: string }> = [];
const results: Turn[] = [];
let failure: string | undefined;

for (let index = 0; index < turns; index++) {
  const task = TASKS[index] as string;
  history.push({ role: "user", content: task });
  // A turn that fails ends the run, not the record: the failure modes that stop a
  // long conversation are the ones this measures.
  let reply: Awaited<ReturnType<typeof complete>>;
  try {
    reply = await complete(endpoint, history, { maxTokens, thinking, temperature: 0, body });
  } catch (error) {
    failure = `turn ${index + 1}: ${error instanceof Error ? error.message : String(error)}`;
    notes.write(`  ${failure}\n`);
    break;
  }
  history.push({ role: "assistant", content: reply.text });

  const turn: Turn = {
    turn: index + 1,
    promptTokens: reply.promptTokens,
    readTokens: reply.readTokens,
    cachedTokens: reply.cachedTokens,
    totalTokens:
      reply.promptTokens !== undefined && reply.completionTokens !== undefined
        ? reply.promptTokens + reply.completionTokens
        : undefined,
    ttftMs: reply.ttftMs,
    prefillRate: reply.promptRate,
    decodeRate: reply.decodeRate,
    stoppedAtBudget: reply.finishReason === "length",
    memory: memoryReading(),
  };
  results.push(turn);
  notes.write(
    `  turn ${String(turn.turn).padStart(2)}: prompt ${num(turn.promptTokens, 0).padStart(6)} tok ` +
      `(${num(turn.readTokens, 0).padStart(5)} read, ${num(turn.cachedTokens, 0).padStart(5)} cached), ` +
      `ttft ${(turn.ttftMs / 1000).toFixed(2)}s, decode ${num(turn.decodeRate)} t/s` +
      `${turn.stoppedAtBudget ? " (hit budget)" : ""}\n`,
  );
}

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
        turns,
        maxTokens,
        tasks: TASKS.slice(0, turns),
        results,
        ...(warmupError !== undefined && { warmupFailure: warmupError }),
        ...(failure !== undefined && { failure }),
      },
      null,
      2,
    )}\n`,
  );
} else {
  const rows = results.map((turn) => [
    String(turn.turn),
    num(turn.promptTokens, 0),
    num(turn.readTokens, 0),
    num(turn.cachedTokens, 0),
    (turn.ttftMs / 1000).toFixed(2),
    num(turn.prefillRate),
    num(turn.decodeRate),
  ]);
  process.stdout.write(
    `\n${table(["turn", "prompt", "read", "cached", "ttft s", "prefill t/s", "decode t/s"], rows)}\n\n`,
  );

  // A trend needs the ends, not every point: compare the first third with the last.
  const third = Math.max(1, Math.floor(results.length / 3));
  const head = results.slice(0, third);
  const tail = results.slice(-third);
  const meanOf = (xs: Turn[], key: "decodeRate" | "ttftMs" | "prefillRate"): number | undefined => {
    const values = xs.map((turn) => turn[key]).filter((value): value is number => value !== undefined);
    return values.length === 0 ? undefined : values.reduce((sum, value) => sum + value, 0) / values.length;
  };
  const decodeHead = meanOf(head, "decodeRate");
  const decodeTail = meanOf(tail, "decodeRate");
  const ttftHead = meanOf(head, "ttftMs");
  const ttftTail = meanOf(tail, "ttftMs");

  process.stdout.write(`  decode   first ${third}: ${num(decodeHead)} t/s   last ${third}: ${num(decodeTail)} t/s`);
  if (decodeHead && decodeTail) {
    process.stdout.write(`   (${(((decodeTail - decodeHead) / decodeHead) * 100).toFixed(0)}%)\n`);
  } else process.stdout.write("\n");
  process.stdout.write(
    `  ttft     first ${third}: ${num(ttftHead && ttftHead / 1000, 2)}s   last ${third}: ${num(ttftTail && ttftTail / 1000, 2)}s\n`,
  );
  if (results.length > 0) {
    // Both ends measure the prompt. Completion tokens would make the printed growth
    // larger than the context growth it names.
    process.stdout.write(
      `  context  ${num(results[0]?.promptTokens, 0)} -> ${num(results.at(-1)?.promptTokens, 0)} tokens\n`,
    );
  }
}
