/**
 * What the host reports about itself: hardware, and memory pressure.
 *
 * A throughput figure means nothing without the hardware it came from, so these
 * readings travel with every stored run. Each parser takes the input's own text rather
 * than producing it, so the parsing is testable against real output.
 */

import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

export interface Machine {
  /** Marketing chip name, e.g. "Apple M4 Pro". */
  chip?: string;
  cores?: number;
  memoryGb?: number;
  platform?: string;
  /** CPU architecture, since the same chip name can ship in two. */
  arch?: string;
  /** Memory pressure at the moment of the reading. Absent when unreadable. */
  memory?: MemoryReading;
}

export interface MemoryReading {
  /** What a new process could claim without swapping, in GiB. */
  availableGb?: number;
  /** Swap in use, in GiB. */
  swapUsedGb?: number;
}

/**
 * Available memory from `vm_stat`, in bytes.
 *
 * Free pages alone is not available memory: inactive, speculative and purgeable
 * pages are reclaimed on demand, so a machine that has been running shows a large
 * inactive count and a small free count. Counting only free pages understates what a
 * process can claim.
 *
 * Undefined when the output does not carry every line, rather than a partial sum.
 */
export function parseVmStat(text: string): number | undefined {
  const size = text.match(/page size of (\d+) bytes/);
  if (!size?.[1]) return undefined;
  const bytesPerPage = Number(size[1]);

  const pages = (label: string): number | undefined => {
    const match = text.match(new RegExp(`${label}:\\s+(\\d+)`));
    return match?.[1] === undefined ? undefined : Number(match[1]);
  };
  const parts = ["Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"].map(pages);
  if (!parts.every((part): part is number => part !== undefined)) return undefined;
  return parts.reduce((sum, part) => sum + part, 0) * bytesPerPage;
}

/** Swap in use, in bytes, from `sysctl -n vm.swapusage`. */
export function parseSwapusage(text: string): number | undefined {
  const match = text.match(/used = ([\d.]+)([MG])/);
  if (!match?.[1] || !match[2]) return undefined;
  const value = Number(match[1]);
  return match[2] === "G" ? value * 1024 ** 3 : value * 1024 ** 2;
}

/** `MemAvailable` and swap in use, in bytes, from `/proc/meminfo`. */
export function parseMeminfo(text: string): { available?: number; swapUsed?: number } {
  const kb = (label: string): number | undefined => {
    const match = text.match(new RegExp(`^${label}:\\s+(\\d+)`, "m"));
    return match?.[1] === undefined ? undefined : Number(match[1]);
  };
  const result: { available?: number; swapUsed?: number } = {};
  const available = kb("MemAvailable");
  if (available !== undefined) result.available = available * 1024;
  const total = kb("SwapTotal");
  const free = kb("SwapFree");
  if (total !== undefined && free !== undefined) result.swapUsed = (total - free) * 1024;
  return result;
}

/**
 * Memory pressure, or nothing.
 *
 * Available memory is read per platform, because `process.availableMemory()` counts
 * only strictly-free pages on macOS and therefore reports a fraction of the headroom.
 *
 * Swap *free* is deliberately absent: macOS grows its swap file on demand, so free
 * swap says nothing about pressure, while used swap does.
 */
export function memoryReading(): MemoryReading {
  const reading: MemoryReading = {};

  const run = (command: string[]): string | undefined => {
    try {
      return Bun.spawnSync(command).stdout?.toString() ?? undefined;
    } catch {
      return undefined;
    }
  };

  if (process.platform === "darwin") {
    const stats = run(["vm_stat"]);
    if (stats) {
      const available = parseVmStat(stats);
      if (available !== undefined) reading.availableGb = Number((available / 1024 ** 3).toFixed(2));
    }
    const swap = run(["sysctl", "-n", "vm.swapusage"]);
    if (swap) {
      const used = parseSwapusage(swap);
      if (used !== undefined) reading.swapUsedGb = Number((used / 1024 ** 3).toFixed(2));
    }
  } else if (process.platform === "linux") {
    let info: string | undefined;
    try {
      info = readFileSync("/proc/meminfo", "utf8");
    } catch {
      info = undefined;
    }
    if (info) {
      const parsed = parseMeminfo(info);
      if (parsed.available !== undefined) reading.availableGb = Number((parsed.available / 1024 ** 3).toFixed(2));
      if (parsed.swapUsed !== undefined) reading.swapUsedGb = Number((parsed.swapUsed / 1024 ** 3).toFixed(2));
    }
  } else {
    try {
      const available = process.availableMemory();
      if (Number.isFinite(available) && available > 0) reading.availableGb = Number((available / 1024 ** 3).toFixed(2));
    } catch {
      // No reading, so the field stays absent.
    }
  }

  return reading;
}

/** Host facts a stored run needs, and nothing that identifies the machine. */
export function machineInfo(): Machine {
  const arch = process.arch;
  const result: Machine = { platform: process.platform, arch };

  if (process.platform === "darwin") {
    const read = (key: string): string | undefined => {
      const out = Bun.spawnSync(["sysctl", "-n", key]).stdout?.toString().trim();
      return out || undefined;
    };
    result.chip = read("machdep.cpu.brand_string");
    const memory = Number(read("hw.memsize"));
    if (Number.isFinite(memory) && memory > 0) result.memoryGb = Math.round(memory / 1024 ** 3);
  }

  try {
    const cpus = availableParallelism();
    if (cpus > 0) result.cores = cpus;
  } catch {
    // A platform that cannot report a count leaves the field absent.
  }

  const memory = memoryReading();
  if (Object.keys(memory).length > 0) result.memory = memory;
  return result;
}
