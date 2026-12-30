/**
 * Backend-agnostic transport for a subagent's pi RPC child: a direct pipe spawn, or
 * terminal-relay.ts hosted in a terminal by a backend module. The relay
 * keeps the JSONL protocol unchanged and adds OSC 7501 status plus an append-only
 * ANSI-styled transcript in the terminal the manager shows on peek. No terminal manager
 * is named here; backends supply the launch step.
 */
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { TerminalBackend, TerminalLaunchRequest, TerminalLaunchResult } from "../shared/terminal-backend";

export type KillSignal = "SIGTERM" | "SIGKILL";

/** The child-process surface rpc.ts drives; one implementation per transport. */
export interface RpcProcess {
  readonly pid: number | undefined;
  readonly killed: boolean;
  write(cmd: Record<string, unknown>): void;
  endStdin(): void;
  kill(signal: KillSignal): void;
  onStdout(listener: (chunk: string) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  onClose(listener: (code: number | null) => void): void;
  onError(listener: (err: Error) => void): void;
  dispose(): void;
}

export interface EnvDiff {
  set: Record<string, string>;
  unset: string[];
}

/** Only the variables the child adds, changes, or drops relative to the parent process. */
export function subagentEnvDiff(parentEnv: NodeJS.ProcessEnv, childEnv: Record<string, string | undefined>): EnvDiff {
  const set: Record<string, string> = {};
  const unset = new Set<string>();
  for (const [key, value] of Object.entries(childEnv)) {
    if (value === undefined) {
      if (parentEnv[key] !== undefined) unset.add(key);
      continue;
    }
    if (parentEnv[key] !== value) set[key] = value;
  }
  for (const key of Object.keys(parentEnv)) {
    if (parentEnv[key] !== undefined && !(key in childEnv)) unset.add(key);
  }
  return { set, unset: [...unset] };
}

/** A short terminal label: lowercase letters, digits, - and _, at most 32 chars. */
export function relayLabel(agent: string, nonce: string, max = 32): string {
  const clean = agent
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const room = Math.max(1, max - nonce.length - 1);
  const base = clean.slice(0, room) || "subagent";
  return `${base}-${nonce}`.slice(0, max);
}

/** Wraps a directly spawned child process behind the RpcProcess interface. */
export function directRpcProcess(child: ChildProcess): RpcProcess {
  let killed = false;
  return {
    get pid() {
      return child.pid ?? undefined;
    },
    get killed() {
      return killed || child.killed;
    },
    write(cmd) {
      if (child.stdin?.writable) child.stdin.write(`${JSON.stringify(cmd)}\n`);
    },
    endStdin() {
      child.stdin?.end();
    },
    kill(signal) {
      killed = true;
      try {
        child.kill(signal);
      } catch {
        /* the child already exited */
      }
    },
    onStdout(listener) {
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => listener(chunk));
    },
    onStderr(listener) {
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => listener(chunk));
    },
    onClose(listener) {
      child.on("close", (code) => listener(code));
    },
    onError(listener) {
      child.on("error", listener);
    },
    dispose() {},
  };
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* not a protocol record */
  }
  return null;
}

/** One relay connection: JSONL commands out, child stdout/control lines in. */
class RelayRpcProcess implements RpcProcess {
  readonly pidKnown: Promise<void>;
  private readonly resolvePid: () => void;
  private readonly socket: net.Socket;
  private readonly cleanup: () => void;
  private pidValue: number | undefined;
  private killedFlag = false;
  private finished = false;
  private buffer = "";
  private stdoutListener: ((chunk: string) => void) | null = null;
  private stderrListener: ((chunk: string) => void) | null = null;
  private closeListener: ((code: number | null) => void) | null = null;
  private pendingStdout: string[] = [];
  private pendingStderr: string[] = [];
  private pendingClose: { code: number | null } | null = null;

  constructor(socket: net.Socket, cleanup: () => void) {
    this.socket = socket;
    this.cleanup = cleanup;
    let resolvePid = () => {};
    this.pidKnown = new Promise<void>((resolve) => {
      resolvePid = resolve;
    });
    this.resolvePid = resolvePid;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.handleData(chunk));
    socket.on("close", () => this.finish(1));
    socket.on("error", () => this.finish(1));
  }

  get pid() {
    return this.pidValue;
  }

  get killed() {
    return this.killedFlag;
  }

  write(cmd: Record<string, unknown>) {
    this.writeRaw(`${JSON.stringify(cmd)}\n`);
  }

  endStdin() {
    this.control({ __relay: "end" });
  }

  kill(signal: KillSignal) {
    this.killedFlag = true;
    this.control({ __relay: "kill", signal });
  }

  onStdout(listener: (chunk: string) => void) {
    this.stdoutListener = listener;
    for (const chunk of this.pendingStdout) listener(chunk);
    this.pendingStdout = [];
  }

  onStderr(listener: (chunk: string) => void) {
    this.stderrListener = listener;
    for (const chunk of this.pendingStderr) listener(chunk);
    this.pendingStderr = [];
  }

  onClose(listener: (code: number | null) => void) {
    this.closeListener = listener;
    if (this.pendingClose) listener(this.pendingClose.code);
  }

  onError(_listener: (err: Error) => void) {
    /* the relay reports failures through stderr and a nonzero exit, not an error event */
  }

  dispose() {
    try {
      this.socket.destroy();
    } catch {
      /* already closed */
    }
    this.cleanup();
  }

  private writeRaw(text: string) {
    if (!this.socket.destroyed && this.socket.writable) this.socket.write(text);
  }

  private control(obj: Record<string, unknown>) {
    this.writeRaw(`${JSON.stringify(obj)}\n`);
  }

  private handleData(chunk: string) {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim()) this.handleLine(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string) {
    const record = parseJsonObject(line);
    const relay = record && typeof record.__relay === "string" ? record.__relay : null;
    if (!record || !relay) {
      this.emitStdout(`${line}\n`);
      return;
    }
    if (this.handleControl(relay, record)) return;
    this.emitStdout(`${line}\n`);
  }

  private handleControl(relay: string, record: Record<string, unknown>): boolean {
    if (relay === "pid") {
      if (typeof record.pid === "number") this.pidValue = record.pid;
      this.resolvePid();
      return true;
    }
    if (relay === "stderr") {
      this.emitStderr(typeof record.text === "string" ? record.text : "");
      return true;
    }
    if (relay === "exit") {
      this.finish(typeof record.code === "number" ? record.code : 1);
      return true;
    }
    return false;
  }

  private emitStdout(chunk: string) {
    if (this.stdoutListener) this.stdoutListener(chunk);
    else this.pendingStdout.push(chunk);
  }

  private emitStderr(chunk: string) {
    if (this.stderrListener) this.stderrListener(chunk);
    else this.pendingStderr.push(chunk);
  }

  private finish(code: number | null) {
    this.resolvePid();
    if (this.finished) return;
    this.finished = true;
    if (this.closeListener) this.closeListener(code);
    else this.pendingClose = { code };
  }
}

export type RelayLauncher = TerminalBackend["launch"];

export interface StartRelayOptions {
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  task?: string;
  envDiff: EnvDiff;
  launch: RelayLauncher;
  signal?: AbortSignal;
  nodePath?: string;
  relayPath?: string;
  connectTimeoutMs?: number;
  pidTimeoutMs?: number;
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function cleanupDirFor(tempDir: string): () => void {
  return () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };
}

interface RelayPaths {
  name: string;
  socketPath: string;
  specPath: string;
  cleanup: () => void;
}

async function prepareRelay(opts: StartRelayOptions): Promise<{ paths: RelayPaths; relayPath: string }> {
  const relayPath = opts.relayPath ?? fileURLToPath(new URL("./terminal-relay.ts", import.meta.url));
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-terminal-relay-"));
  const socketPath = path.join(tempDir, "s");
  const specPath = path.join(tempDir, "spec.json");
  const name = relayLabel(opts.agent, randomNonce());
  const spec = {
    socket: socketPath,
    connectTimeoutMs: opts.connectTimeoutMs ?? 15_000,
    label: name,
    task: opts.task ?? "",
    command: opts.command,
    args: opts.args,
    cwd: opts.cwd,
    env: opts.envDiff,
  };
  await fs.promises.writeFile(specPath, JSON.stringify(spec), { encoding: "utf8", mode: 0o600 });
  return { paths: { name, socketPath, specPath, cleanup: cleanupDirFor(tempDir) }, relayPath };
}

function listenUnix(server: net.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
}

function watchConnection(
  server: net.Server,
  onSocket: (socket: net.Socket) => void,
): { connected: Promise<net.Socket>; fail: (error: Error) => void } {
  let fail: (error: Error) => void = () => {};
  const connected = new Promise<net.Socket>((resolve, reject) => {
    fail = reject;
    server.on("connection", (conn) => {
      onSocket(conn);
      resolve(conn);
    });
    server.on("error", reject);
  });
  return { connected, fail };
}

function cleanupAfterFailure(
  server: net.Server,
  transport: RelayRpcProcess | null,
  socket: net.Socket | null,
  launchedResult: TerminalLaunchResult | null,
  cleanup: () => void,
): void {
  server.close();
  transport?.dispose();
  try {
    socket?.destroy();
  } catch {
    /* already destroyed */
  }
  try {
    launchedResult?.kill?.();
  } catch {
    /* best effort */
  }
  cleanup();
}

/**
 * Starts terminal-relay.ts through the supplied launcher and connects to it over
 * a socket. Resolves after the relay reports its child pid, so the returned process
 * has a pid and buffers anything received before listeners attach.
 */
export async function startRelayProcess(opts: StartRelayOptions): Promise<RpcProcess> {
  if (opts.signal?.aborted) throw abortError();
  const { paths, relayPath } = await prepareRelay(opts);
  const server = net.createServer();
  let socket: net.Socket | null = null;
  let transport: RelayRpcProcess | null = null;
  let launchedResult: TerminalLaunchResult | null = null;
  try {
    await listenUnix(server, paths.socketPath);
    const { connected, fail } = watchConnection(server, (conn) => {
      socket = conn;
    });
    if (opts.signal?.aborted) throw abortError();
    const launchInput: TerminalLaunchRequest = {
      label: paths.name,
      cwd: opts.cwd,
      command: opts.nodePath ?? process.execPath,
      args: [relayPath, paths.specPath],
    };
    const launched = opts.launch(launchInput, opts.signal).then(
      (result) => {
        if (opts.signal?.aborted) {
          result.kill?.();
          throw abortError();
        }
        launchedResult = result;
        return result;
      },
      (error: unknown) => {
        fail(error instanceof Error ? error : new Error(String(error)));
        throw error;
      },
    );
    launched.catch(() => {});
    const conn = await raceAbort(
      withTimeout(connected, opts.connectTimeoutMs ?? 20_000, "terminal relay did not connect"),
      opts.signal,
    );
    socket = conn;
    await raceAbort(launched, opts.signal);
    server.close();
    transport = new RelayRpcProcess(conn, paths.cleanup);
    await raceAbort(
      withTimeout(transport.pidKnown, opts.pidTimeoutMs ?? 15_000, "terminal relay did not start its child"),
      opts.signal,
    );
    return transport;
  } catch (error) {
    cleanupAfterFailure(server, transport, socket, launchedResult, paths.cleanup);
    throw opts.signal?.aborted ? abortError() : error;
  }
}

function randomNonce(): string {
  return randomBytes(2).toString("hex");
}
