/**
 * Command-line plumbing shared by the tools in this directory: the flag table, the
 * numeric readers, and the one positional argument each tool takes.
 */

import { type CliSpec, scriptCli } from "../../../../config/shared/cli";

/** Flags every tool here shares. */
export const COMMON_FLAGS: CliSpec["flags"] = [
  {
    key: "base-url",
    type: "string",
    usage: "--base-url <url>",
    help: "OpenAI-compatible base URL, e.g. http://127.0.0.1:8080/v1",
  },
  { key: "api-key", type: "string", usage: "--api-key <key>", help: "bearer token for the server, when it needs one" },
  {
    key: "thinking",
    type: "string",
    usage: "--thinking <level>",
    help: "omit|none|low|medium|high|xhigh (default omit, which sends nothing about thinking)",
  },
  {
    key: "note",
    type: "string",
    usage: "--note <text>",
    help: "free-form settings the server does not report, e.g. 'kv=f16 checkpoints=9 cram=8GiB'",
  },
  {
    key: "body",
    type: "string",
    usage: "--body <json>",
    help: "extra request-body fields as JSON, merged last so they override the defaults, e.g. '{\"top_k\": 20}'",
  },
  { key: "json", type: "boolean", usage: "--json", help: "emit JSON on stdout instead of a table" },
  { key: "help", type: "boolean", short: "h", global: true, usage: "-h, --help", help: "this help" },
];

/** Read a numeric flag, falling back when absent or not a number. */
export function numberFlag(value: string | boolean | string[] | undefined, fallback: number): number {
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Read a comma-separated numeric list flag, keeping only whole positive numbers. */
export function listFlag(value: string | boolean | string[] | undefined, fallback: number[]): number[] {
  if (typeof value !== "string") return fallback;
  const parsed = value
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((entry) => Number.isInteger(entry) && entry > 0);
  return parsed.length > 0 ? parsed : fallback;
}

/** Parse argv for a tool that takes one model id. */
export function parseModelArg(spec: CliSpec): { model: string; values: Record<string, unknown> } {
  const parsed = scriptCli(spec);
  // `scriptCli` enforces the arity and exits, so an argument is present here.
  const model = parsed.args[0] as string;
  return { model, values: parsed.values as Record<string, unknown> };
}

/** A free-form note, or undefined when the flag was absent or blank. */
export function noteFlag(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Extra request-body fields from `--body`, or undefined when absent. */
export function bodyFlag(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`--body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("--body must be a JSON object of request fields");
  }
  return parsed as Record<string, unknown>;
}
