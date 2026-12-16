/**
 * Kernel sandbox-violation watcher for the confined shell.
 *
 * Every deny rule in `profile.sbpl` appends the invocation's `SANDBOX_LOG_TAG` to
 * the kernel's `com.apple.sandbox.reporting` message. One `log stream` per pi
 * process filters on this session's tag prefix, attributes violations by tag, and
 * hands them to the tool call that caused them. It runs outside the confined
 * shell, on the host Node process.
 *
 * The log stream is best effort: if it cannot start or exits, calls still run and
 * the output-based hint fallback handles them.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isNetworkViolation, parseViolationLine, type SandboxViolation } from "./wrap";

export interface LogStreamProcess {
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  onError(listener: (error: Error) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export type LogStreamSpawner = (args: readonly string[]) => LogStreamProcess;

export interface SandboxLogWatcherOptions {
  spawner?: LogStreamSpawner;
  graceMs?: number;
  readyTimeoutMs?: number;
  /** Session prefix; a unique suffix is appended per call. */
  sessionPrefix?: string;
}

export interface SandboxCallLog {
  readonly tag: string;
  readonly violations: SandboxViolation[];
  readonly waiters: Set<() => void>;
}

const DEFAULT_GRACE_MS = 10;
const DEFAULT_READY_TIMEOUT_MS = 500;
const LOG_BIN = "/usr/bin/log";

function spawnLogStream(args: readonly string[]): LogStreamProcess {
  const child = spawn(LOG_BIN, [...args], { stdio: ["ignore", "pipe", "ignore"] });
  return {
    stdout: child.stdout,
    onError: (listener) => {
      child.on("error", listener);
    },
    onExit: (listener) => {
      child.on("exit", (code) => listener(code));
    },
    kill: () => {
      child.kill();
    },
  };
}

export class SandboxLogWatcher {
  private readonly spawner: LogStreamSpawner;
  private readonly graceMs: number;
  private readonly readyTimeoutMs: number;
  private readonly prefix: string;
  private counter = 0;
  private proc: LogStreamProcess | null = null;
  private readyPromise: Promise<boolean> | null = null;
  private failReady: (() => void) | null = null;
  private started = false;
  private stopped = false;
  private buffer = "";
  private readonly pending = new Map<string, SandboxCallLog>();

  constructor(options: SandboxLogWatcherOptions = {}) {
    this.spawner = options.spawner ?? spawnLogStream;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.prefix = options.sessionPrefix ?? `pi-sbx-${randomBytes(6).toString("hex")}-`;
  }

  start(): void {
    this.stopped = false;
    this.started = true;
    if (!this.proc && !this.readyPromise) this.spawnStream();
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    const proc = this.proc;
    const failReady = this.failReady;
    this.proc = null;
    this.readyPromise = null;
    this.failReady = null;
    proc?.kill();
    failReady?.();
    this.pending.clear();
    this.buffer = "";
  }

  async ensureReady(): Promise<boolean> {
    if (this.stopped) return false;
    if (!this.started) this.start();
    else if (!this.proc && !this.readyPromise) this.spawnStream();
    return this.readyPromise ?? Promise.resolve(false);
  }

  begin(): SandboxCallLog {
    const tag = `${this.prefix}${++this.counter}`;
    const call: SandboxCallLog = { tag, violations: [], waiters: new Set() };
    this.pending.set(tag, call);
    return call;
  }

  /** Take the violations for a completed call, waiting briefly for a late network event. */
  async finish(call: SandboxCallLog): Promise<SandboxViolation[]> {
    try {
      if (this.proc) await this.waitForNetwork(call, this.graceMs);
      return [...call.violations];
    } finally {
      this.pending.delete(call.tag);
    }
  }

  end(call: SandboxCallLog): void {
    this.pending.delete(call.tag);
  }

  private logArgs(): string[] {
    return ["stream", "--style", "ndjson", "--predicate", `eventMessage CONTAINS "${this.prefix}"`];
  }

  private spawnStream(): void {
    this.buffer = "";
    let resolveReady!: (ready: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    this.readyPromise = ready;
    let settled = false;
    let proc: LogStreamProcess | null = null;
    let timer: NodeJS.Timeout | undefined;
    let failed = false;

    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveReady(ok);
    };
    const settleReady = () => {
      if (settled) return;
      this.failReady = null;
      if (timer) clearTimeout(timer);
      settle(true);
    };
    const fail = () => {
      if (failed) return;
      failed = true;
      if (this.proc === proc) {
        this.proc = null;
        this.readyPromise = null;
        this.failReady = null;
      }
      settle(false);
    };
    this.failReady = fail;

    try {
      proc = this.spawner(this.logArgs());
    } catch {
      this.proc = null;
      this.readyPromise = null;
      this.failReady = null;
      settle(false);
      return;
    }
    this.proc = proc;
    timer = setTimeout(() => {
      proc?.kill();
      fail();
    }, this.readyTimeoutMs);
    proc.onError(fail);
    proc.onExit(() => {
      fail();
    });
    proc.stdout?.on("data", (chunk) => {
      if (this.proc !== proc) return;
      this.consume(chunk, () => {
        if (this.proc === proc) settleReady();
      });
    });
  }

  private consume(chunk: Buffer | string, onHeader: () => void): void {
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString();
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("Filtering the log data")) {
        onHeader();
        continue;
      }
      const violation = parseViolationLine(line);
      if (!violation) continue;
      const call = this.pending.get(violation.tag);
      if (!call) continue;
      call.violations.push(violation);
      for (const wake of call.waiters) wake();
    }
  }

  private waitForNetwork(call: SandboxCallLog, ms: number): Promise<void> {
    if (ms <= 0 || call.violations.some(isNetworkViolation)) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let onEvent: (() => void) | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        if (onEvent) call.waiters.delete(onEvent);
        if (timer) clearTimeout(timer);
        resolve();
      };
      onEvent = () => {
        if (call.violations.some(isNetworkViolation)) done();
      };
      call.waiters.add(onEvent);
      timer = setTimeout(done, ms);
    });
  }
}
