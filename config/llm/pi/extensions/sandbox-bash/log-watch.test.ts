import { describe, expect, it } from "bun:test";
import { type LogStreamProcess, SandboxLogWatcher, type SandboxLogWatcherOptions } from "./log-watch";

const PREFIX = "test-prefix-";
const HEADER = `Filtering the log data using "composedMessage CONTAINS \\"${PREFIX}\\""\n`;

function eventLine(tag: string, capability = "network-outbound remote:*:443"): string {
  return JSON.stringify({ eventMessage: `Sandbox: tool(4242) deny(1) ${capability}\n${tag}` });
}

function fakeProcess() {
  const data: Array<(chunk: Buffer | string) => void> = [];
  const errors: Array<(error: Error) => void> = [];
  const exits: Array<(code: number | null) => void> = [];
  let kills = 0;
  const proc: LogStreamProcess = {
    stdout: {
      on: (_event, listener) => {
        data.push(listener);
      },
    },
    onError: (listener) => {
      errors.push(listener);
    },
    onExit: (listener) => {
      exits.push(listener);
    },
    kill: () => {
      kills++;
    },
  };
  return {
    proc,
    emit: (text: string) => {
      for (const listener of data) listener(text);
    },
    fail: () => {
      for (const listener of errors) listener(new Error("log stream failed"));
    },
    exit: (code: number | null) => {
      for (const listener of exits) listener(code);
    },
    kills: () => kills,
  };
}

function setup(options: Omit<SandboxLogWatcherOptions, "spawner" | "sessionPrefix"> = {}) {
  const processes: ReturnType<typeof fakeProcess>[] = [];
  const spawnArgs: string[][] = [];
  const watcher = new SandboxLogWatcher({
    sessionPrefix: PREFIX,
    ...options,
    spawner: (args) => {
      spawnArgs.push([...args]);
      const process = fakeProcess();
      processes.push(process);
      return process.proc;
    },
  });
  return { watcher, processes, spawnArgs };
}

async function startReady(options: Omit<SandboxLogWatcherOptions, "spawner" | "sessionPrefix"> = {}) {
  const context = setup(options);
  context.watcher.start();
  const ready = context.watcher.ensureReady();
  context.processes[0]?.emit(HEADER);
  expect(await ready).toBe(true);
  return context;
}

describe("SandboxLogWatcher", () => {
  it("streams ndjson with this session's tag predicate and becomes ready on the header", async () => {
    const { watcher, processes, spawnArgs } = setup();
    watcher.start();
    const ready = watcher.ensureReady();
    expect(spawnArgs).toEqual([["stream", "--style", "ndjson", "--predicate", `eventMessage CONTAINS "${PREFIX}"`]]);
    processes[0]?.emit("Filtering the log");
    processes[0]?.emit(` data using "composedMessage CONTAINS \\"${PREFIX}\\""\n`);
    expect(await ready).toBe(true);
    watcher.stop();
  });

  it("starts lazily when ensureReady is called before start", async () => {
    const { watcher, processes, spawnArgs } = setup();
    const ready = watcher.ensureReady();
    expect(spawnArgs).toHaveLength(1);
    processes[0]?.emit(HEADER);
    expect(await ready).toBe(true);
    watcher.stop();
  });

  it("start is idempotent while the stream is live", async () => {
    const { watcher, processes } = await startReady();
    watcher.start();
    expect(processes).toHaveLength(1);
    watcher.stop();
  });

  it("attributes violations by tag and ignores unrelated lines", async () => {
    const { watcher, processes } = await startReady({ graceMs: 0 });
    const first = watcher.begin();
    const second = watcher.begin();
    expect(first.tag).toBe(`${PREFIX}1`);
    expect(second.tag).toBe(`${PREFIX}2`);
    const process = processes[0];
    process?.emit(`${eventLine(first.tag)}\n`);
    process?.emit(
      `${JSON.stringify({ eventMessage: `Sandbox: other(1) deny(1) network-outbound remote:*:9\n${PREFIX}other` })}\n`,
    );
    process?.emit("not json\n");
    process?.emit(`${eventLine(first.tag, "file-write-create /tmp/example dir/file")}\n`);

    const firstViolations = await watcher.finish(first);
    const secondViolations = await watcher.finish(second);
    expect(firstViolations.map((v) => [v.operation, v.target])).toEqual([
      ["network-outbound", "remote:*:443"],
      ["file-write-create", "/tmp/example dir/file"],
    ]);
    expect(secondViolations).toEqual([]);
    watcher.stop();
  });

  it("waits briefly for a late network event before returning", async () => {
    const { watcher, processes } = await startReady({ graceMs: 100 });
    const call = watcher.begin();
    const process = processes[0];
    process?.emit(`${eventLine(call.tag, "file-write-data /dev/dtracehelper")}\n`);
    const pending = watcher.finish(call);
    // A non-network event during the wait must not end it early.
    process?.emit(`${eventLine(call.tag, "file-read-data /tmp/example")}\n`);
    setTimeout(() => process?.emit(`${eventLine(call.tag)}\n`), 5);
    const violations = await pending;
    expect(violations.some((v) => v.operation === "network-outbound")).toBe(true);
    watcher.stop();
  });

  it("returns without waiting when a network event is already present", async () => {
    const { watcher, processes } = await startReady({ graceMs: 1_000 });
    const call = watcher.begin();
    processes[0]?.emit(`${eventLine(call.tag)}\n`);
    const before = Date.now();
    const violations = await watcher.finish(call);
    expect(violations).toHaveLength(1);
    expect(Date.now() - before).toBeLessThan(250);
    watcher.stop();
  });

  it("does not schedule a grace timer when grace is off", async () => {
    const { watcher } = await startReady({ graceMs: 0 });
    const call = watcher.begin();
    const original = globalThis.setTimeout;
    let scheduled = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      scheduled++;
      return original(...args);
    }) as typeof setTimeout;
    try {
      expect(await watcher.finish(call)).toEqual([]);
      expect(scheduled).toBe(0);
    } finally {
      globalThis.setTimeout = original;
      watcher.stop();
    }
  });

  it("returns after the grace window when no network event arrives", async () => {
    const { watcher } = await startReady({ graceMs: 10 });
    const call = watcher.begin();
    expect(await watcher.finish(call)).toEqual([]);
    watcher.stop();
  });

  it("does not wait for grace when the stream is not running", async () => {
    const { watcher } = setup({ graceMs: 1_000 });
    const call = watcher.begin();
    const before = Date.now();
    expect(await watcher.finish(call)).toEqual([]);
    expect(Date.now() - before).toBeLessThan(250);
    watcher.stop();
  });

  it("reports false and kills the stream when readiness times out", async () => {
    const { watcher, processes } = setup({ readyTimeoutMs: 5 });
    watcher.start();
    expect(await watcher.ensureReady()).toBe(false);
    expect(processes[0]?.kills()).toBe(1);
    watcher.stop();
  });

  it("reports false when the log stream cannot spawn", async () => {
    const watcher = new SandboxLogWatcher({
      sessionPrefix: PREFIX,
      spawner: () => {
        throw new Error("missing log");
      },
    });
    watcher.start();
    expect(await watcher.ensureReady()).toBe(false);
    watcher.stop();
  });

  it("reports false after stop and stops a pending readiness wait", async () => {
    const { watcher, processes } = setup();
    watcher.start();
    const pending = watcher.ensureReady();
    watcher.stop();
    expect(await pending).toBe(false);
    expect(processes[0]?.kills()).toBe(1);
    expect(await watcher.ensureReady()).toBe(false);
    expect(processes).toHaveLength(1);
  });

  it("reports false when the stream errors before the header", async () => {
    const { watcher, processes } = setup();
    watcher.start();
    const pending = watcher.ensureReady();
    processes[0]?.fail();
    expect(await pending).toBe(false);
    watcher.stop();
  });

  it("respawns after the stream exits without carrying a partial line", async () => {
    const { watcher, processes } = await startReady();
    processes[0]?.emit("Filtering the");
    processes[0]?.exit(1);
    const pending = watcher.ensureReady();
    expect(processes).toHaveLength(2);
    processes[1]?.emit(HEADER);
    expect(await pending).toBe(true);
    watcher.stop();
  });

  it("does not deliver a violation after its call was ended", async () => {
    const { watcher, processes } = await startReady({ graceMs: 0 });
    const call = watcher.begin();
    watcher.end(call);
    processes[0]?.emit(`${eventLine(call.tag)}\n`);
    expect(await watcher.finish(call)).toEqual([]);
    watcher.stop();
  });
});
