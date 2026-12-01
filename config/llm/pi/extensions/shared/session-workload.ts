/**
 * How this machine actually spends tokens, read from the pi session files.
 *
 * One aggregate across every model and project in the window, because a cost mix
 * is a property of how the person works, not of one model: the same 90% cache
 * share applies whether the model is cheap or dear. Consumers price their own
 * candidate rates against these shares.
 *
 * Node APIs only: the scan runs under Bun and the extensions under Node, and
 * only the intersection is safe.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SESSIONS_DIR = join(homedir(), ".pi", "agent", "sessions");
export const WORKLOAD_WINDOW_MS = 1000 * 60 * 60 * 24 * 30;

export interface SessionWorkload {
  /** Uncached prompt tokens. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reqs: number;
  /** Provider-billed spend, the real-price baseline. */
  recordedCost: number;
  /** Span between the first and last counted message. */
  coverMs: number;
  /** Recorded spend per model id. */
  byModel: Map<string, { reqs: number; cost: number }>;
}

export interface WorkloadOptions {
  sessionsDir?: string;
}

/** Aggregate token volumes across every session file in the window. */
export function loadSessionWorkload(options: WorkloadOptions = {}): SessionWorkload | null {
  const dir = options.sessionsDir ?? SESSIONS_DIR;
  const cutoff = Date.now() - WORKLOAD_WINDOW_MS;

  let projDirs: string[];
  try {
    projDirs = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name));
  } catch {
    return null;
  }

  const agg = {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reqs: 0,
    recordedCost: 0,
    coverMs: 0,
    byModel: new Map<string, { reqs: number; cost: number }>(),
  };
  let minTs = Infinity;
  let maxTs = 0;

  for (const projectDir of projDirs) {
    let files: string[] = [];
    try {
      files = readdirSync(projectDir).filter((file) => file.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const path = join(projectDir, file);
      let lines: string[];
      try {
        if (statSync(path).mtimeMs < cutoff) continue;
        lines = readFileSync(path, "utf-8").split("\n");
      } catch {
        continue;
      }
      for (const line of lines) {
        if (!line.includes('"usage"')) continue;
        let entry: {
          timestamp?: string;
          message?: {
            role?: string;
            model?: string;
            usage?: {
              input?: number;
              output?: number;
              cacheRead?: number;
              cacheWrite?: number;
              totalTokens?: number;
              cost?: { total?: number };
            };
          };
        };
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const usage = entry.message?.role === "assistant" ? entry.message.usage : undefined;
        if (!usage?.totalTokens) continue;
        agg.input += usage.input ?? 0;
        agg.output += usage.output ?? 0;
        agg.cacheRead += usage.cacheRead ?? 0;
        agg.cacheWrite += usage.cacheWrite ?? 0;
        agg.reqs++;
        agg.recordedCost += usage.cost?.total ?? 0;
        const modelId = entry.message?.model ?? "?";
        const perModel = agg.byModel.get(modelId) ?? { reqs: 0, cost: 0 };
        perModel.reqs++;
        perModel.cost += usage.cost?.total ?? 0;
        agg.byModel.set(modelId, perModel);
        const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
        if (Number.isFinite(ts)) {
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) maxTs = ts;
        }
      }
    }
  }

  if (agg.reqs === 0) return null;
  agg.coverMs = Number.isFinite(minTs) && maxTs > minTs ? maxTs - minTs : WORKLOAD_WINDOW_MS;
  return agg;
}

/** Share of traffic on each axis, normalized so the three add to 1. */
export interface MixShares {
  uncached: number;
  cached: number;
  output: number;
}

export function workloadShares(workload: SessionWorkload | null): MixShares | undefined {
  if (!workload) return undefined;
  const total = workload.input + workload.cacheRead + workload.output;
  if (total <= 0) return undefined;
  return {
    uncached: workload.input / total,
    cached: workload.cacheRead / total,
    output: workload.output / total,
  };
}

export interface RouteRates {
  inputPerM: number;
  /** Undefined when the route lists no cache tier, which is not the same as free. */
  cacheReadPerM?: number;
  outputPerM: number;
}

/**
 * Cost of a million tokens at this mix. A route with no cache tier bills cached
 * tokens at its input rate, which is what a provider without a cache discount
 * actually charges.
 */
export function costForMix(rates: RouteRates, shares: MixShares): number {
  const cache = rates.cacheReadPerM ?? rates.inputPerM;
  return shares.uncached * rates.inputPerM + shares.cached * cache + shares.output * rates.outputPerM;
}
