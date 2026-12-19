/**
 * Decode throughput by content type: code, table and prose.
 *
 * Speculative decoding accepts more drafts on predictable code and table output than on
 * prose, so a single prose speed figure can pick the wrong drafter or depth. Each category
 * runs fixed prompts and reports its own counts, TTFT, prefill rate and decode rate.
 * Nothing here scores answer quality.
 *
 * Usage:
 *   bun scripts/llm/bench/probes/content.ts <model> [--repeats 2]
 *   bun scripts/llm/bench/probes/content.ts <model> --base-url http://127.0.0.1:8080/v1
 */

import type { CliSpec } from "../../../../config/shared/cli";
import { bodyFlag, COMMON_FLAGS, noteFlag, numberFlag, parseModelArg } from "../lib/flags.js";
import { num, seconds, table } from "../lib/format.js";
import { machineInfo } from "../lib/host.js";
import { complete, type Endpoint, resolveEndpoint, serverInfo, thinkingFlag, warmup } from "../lib/shared.js";

const SPEC: CliSpec = {
  name: "bench-content",
  summary: "measure decode throughput by content type (code, table, prose)",
  usage: "bun scripts/llm/bench/probes/content.ts <model> [flags]",
  args: "<model>",
  arity: { min: 1, max: 1 },
  flags: [
    ...COMMON_FLAGS,
    {
      key: "repeats",
      type: "string",
      usage: "--repeats <n>",
      help: "distinct prompts per category, 1-3 (default 2)",
    },
    {
      key: "max-tokens",
      type: "string",
      usage: "--max-tokens <n>",
      help: "reply cap per prompt (default 400; 0 omits it, so the model stops on its own)",
    },
  ],
};

const CATEGORIES = ["code", "table", "prose"] as const;
type Category = (typeof CATEGORIES)[number];

/**
 * Fixed prompts per category, all synthetic. Each repeat uses a different prompt so the
 * same prompt is not sent twice.
 */
const TASKS: Record<Category, ReadonlyArray<{ name: string; prompt: string }>> = {
  code: [
    {
      name: "lru-cache",
      prompt:
        "Write a Python implementation of an LRU cache using collections.OrderedDict, including get, put, delete, and at least four pytest unit tests with type annotations. Return only the code.",
    },
    {
      name: "csv-parser",
      prompt:
        "Write a Python module that parses CSV text into records with a header row, handles quoted fields and escaped quotes, validates row widths, and includes pytest tests and type annotations. Return only the code.",
    },
    {
      name: "bst",
      prompt:
        "Write a Python implementation of a binary search tree with insert, search, delete, and an in-order iterator, plus at least four pytest unit tests with type annotations. Return only the code.",
    },
  ],
  table: [
    {
      name: "countries",
      prompt:
        "Produce a markdown table of 20 European countries with columns country, capital, population, and area in km2. Return only the table.",
    },
    {
      name: "elements",
      prompt:
        "Produce a markdown table of 20 chemical elements with columns name, symbol, atomic number, and category. Return only the table.",
    },
    {
      name: "languages",
      prompt:
        "Produce a markdown table of 15 programming languages with columns language, year, paradigm, and typing discipline. Return only the table.",
    },
  ],
  prose: [
    {
      name: "scheduler",
      prompt:
        "Explain how a modern operating system schedules threads: cover run queues, priority inversion, wakeup preemption, and how a scheduler avoids starvation, with the tradeoffs of each policy.",
    },
    {
      name: "http-request",
      prompt:
        "Describe the full lifecycle of an HTTP request from a browser address bar to a rendered page, covering DNS, connection setup, TLS, caching layers, and what each step can fail on.",
    },
    {
      name: "garbage-collection",
      prompt:
        "Explain how a tracing garbage collector works: roots and reachability, mark-sweep, generational collection, write barriers, and the pause-time tradeoffs.",
    },
  ],
};

interface Task {
  category: Category;
  name: string;
  prompt: string;
}

interface Sample {
  category: Category;
  task: string;
  promptTokens?: number;
  readTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  ttftMs: number;
  prefillRate?: number;
  decodeRate?: number;
  stoppedAtBudget: boolean;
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
const maxTokens = numberFlag(values["max-tokens"] as string | undefined, 400);
const requestedRepeats = numberFlag(values.repeats as string | undefined, 2);
const promptsPerCategory = Math.min(...CATEGORIES.map((category) => TASKS[category].length));
if (!Number.isInteger(maxTokens) || maxTokens < 0) {
  throw new Error(`--max-tokens ${maxTokens} is not a count; give a whole number of at least zero`);
}
if (!Number.isInteger(requestedRepeats) || requestedRepeats < 1) {
  throw new Error(`--repeats ${requestedRepeats} is not a count; give a whole number of at least one`);
}
if (requestedRepeats > promptsPerCategory) {
  throw new Error(`--repeats ${requestedRepeats} is more than the ${promptsPerCategory} prompts per category`);
}
const repeats = requestedRepeats;
const tasks: Task[] = CATEGORIES.flatMap((category) =>
  TASKS[category].slice(0, repeats).map((task) => ({ category, ...task })),
);

notes.write(`\ncontent mix\n`);
notes.write(`  endpoint  ${endpoint.baseUrl}\n`);
notes.write(`  model     ${endpoint.model}\n`);
notes.write(`  settings  ${repeats} prompt(s) per category (${CATEGORIES.join(", ")}), thinking ${thinking}, `);
notes.write(maxTokens === 0 ? "no reply cap\n\n" : `cap ${maxTokens} tokens\n\n`);

const warmupError = await warmup(endpoint, thinking, body);
if (warmupError) notes.write(`  warm-up   failed (${warmupError}); the first sample carries start-up cost\n\n`);

const results: Sample[] = [];
let failure: string | undefined;

for (const task of tasks) {
  let reply: Awaited<ReturnType<typeof complete>>;
  try {
    reply = await complete(endpoint, [{ role: "user", content: task.prompt }], {
      maxTokens,
      thinking,
      temperature: 0,
      body,
    });
  } catch (error) {
    failure = `${task.category}/${task.name}: ${error instanceof Error ? error.message : String(error)}`;
    notes.write(`  ${failure}\n`);
    break;
  }
  const sample: Sample = {
    category: task.category,
    task: task.name,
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
  };
  results.push(sample);
  notes.write(
    `  ${task.category.padEnd(5)} ${task.name}: ttft ${seconds(sample.ttftMs)}s, decode ${num(sample.decodeRate)} t/s` +
      `${sample.stoppedAtBudget ? " (hit budget)" : ""}\n`,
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
        repeats,
        maxTokens,
        tasks: tasks.map(({ category, name, prompt }) => ({ category, task: name, prompt })),
        results,
        ...(warmupError !== undefined && { warmupFailure: warmupError }),
        ...(failure !== undefined && { failure }),
      },
      null,
      2,
    )}\n`,
  );
} else {
  const rows = results.map((sample) => [
    sample.category,
    sample.task,
    num(sample.promptTokens, 0),
    num(sample.readTokens, 0),
    num(sample.cachedTokens, 0),
    seconds(sample.ttftMs),
    num(sample.prefillRate),
    num(sample.decodeRate),
    sample.stoppedAtBudget ? "yes" : "no",
  ]);
  process.stdout.write(
    `\n${table(["category", "task", "prompt", "read", "cached", "ttft s", "prefill t/s", "decode t/s", "cap"], rows)}\n\n`,
  );
  const decodeSummary = CATEGORIES.map((category) => {
    const rates = results
      .filter((sample) => sample.category === category)
      .map((sample) => sample.decodeRate)
      .filter((value): value is number => value !== undefined);
    const mean = rates.length === 0 ? undefined : rates.reduce((sum, value) => sum + value, 0) / rates.length;
    return `${category}: ${num(mean)} t/s`;
  }).join("   ");
  process.stdout.write(`  decode  ${decodeSummary}\n`);
}
