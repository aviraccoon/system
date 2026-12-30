import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { TerminalLaunchRequest } from "../shared/terminal-backend";
import { directRpcProcess, relayLabel, startRelayProcess, subagentEnvDiff } from "./terminal-transport";

const RELAY_PATH = fileURLToPath(new URL("./terminal-relay.ts", import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  dirs.push(dir);
  return dir;
}

async function waitFor<T>(check: () => T | undefined | false | null, ms = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > ms) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const FAKE_CHILD = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
console.log(JSON.stringify({ type: "env", subagent: process.env.PI_SUBAGENT ?? null, dropped: process.env.DROPPED ?? null }));
console.error("child-stderr-line");
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "prompt") {
    console.log(JSON.stringify({ type: "agent_start" }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "thinking-step" } }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "answer:" } }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello" } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final:" + cmd.message }], stopReason: "stop" } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "more" }], stopReason: "toolUse" } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "more" }], stopReason: "pending" } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "deep-plan" }, { type: "text", text: "cut" }], stopReason: "length" } }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "second-thought\\n" } }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "next" } }));
    console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final-second" }], stopReason: "stop" } }));
    console.log(JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "a" } }));
    console.log(JSON.stringify({ type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "line" }] }, isError: true, durationMs: 3 }));
    console.log(JSON.stringify({ type: "extension_ui_request", id: "q1", method: "confirm", title: "Allow run?" }));
  } else if (cmd.type === "steer") console.log(JSON.stringify({ type: "seen", kind: "steer", message: cmd.message }));
  else if (cmd.type === "set_model") console.log(JSON.stringify({ type: "seen", kind: "set_model", provider: cmd.provider, modelId: cmd.modelId }));
  else if (cmd.type === "abort") console.log(JSON.stringify({ type: "seen", kind: "abort" }));
  else if (cmd.type === "extension_ui_response") console.log(JSON.stringify({ type: "seen", kind: "ui_response" }));
  else console.log(JSON.stringify({ type: "unknown", cmd }));
});
rl.on("close", () => {
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  setTimeout(() => process.exit(0), 10);
});
`;

const IDLE_CHILD = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
console.error("child-stderr-line");
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type !== "prompt") return;
  console.log(JSON.stringify({ type: "agent_start" }));
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer:" + cmd.message }], stopReason: "stop" } }));
});
rl.on("close", () => {
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  setTimeout(() => process.exit(0), 10);
});
`;

function script(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

describe("relay helpers", () => {
  test("env diff carries only changed, added and dropped variables", () => {
    const parent: NodeJS.ProcessEnv = { KEEP: "same", CHANGE: "old", DROP: "1", UNSET_VALUE: "1" };
    const diff = subagentEnvDiff(parent, {
      KEEP: "same",
      CHANGE: "new",
      ADDED: "yes",
      UNSET_VALUE: undefined,
    });
    expect(diff.set).toEqual({ CHANGE: "new", ADDED: "yes" });
    expect([...diff.unset].sort()).toEqual(["DROP", "UNSET_VALUE"]);
  });

  test("relayLabel is lowercase, terminal-safe, bounded and falls back when empty", () => {
    expect(relayLabel("Reviewer", "ab12")).toBe("reviewer-ab12");
    expect(relayLabel("My Agent/With Dots", "ab12")).toBe("my-agent-with-dots-ab12");
    expect(relayLabel("!!!", "ab12")).toBe("subagent-ab12");
    const long = relayLabel("a".repeat(80), "abcd");
    expect(long.length).toBe(32);
    expect(long).toMatch(/^[a-z0-9_-]+$/);
    expect(relayLabel("UPPER", "0011", 8)).toBe("upp-0011");
  });
});

describe("direct rpc process", () => {
  const DIRECT_CHILD = `
import readline from "node:readline";
console.error("direct-stderr");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => { const cmd = JSON.parse(line); console.log("got:" + cmd.message); });
rl.on("close", () => { console.log("closed"); setTimeout(() => process.exit(0), 10); });
`;

  test("wires stdio, writes JSONL commands and resolves close", async () => {
    const dir = tempDir();
    const childScript = script(dir, "direct-child.mjs", DIRECT_CHILD);
    const child = spawn(process.execPath, [childScript], { stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    const proc = directRpcProcess(child);
    let out = "";
    let err = "";
    let code: number | null | undefined;
    proc.onStdout((chunk) => {
      out += chunk;
    });
    proc.onStderr((chunk) => {
      err += chunk;
    });
    proc.onClose((closeCode) => {
      code = closeCode;
    });
    proc.write({ type: "prompt", message: "hi" });
    await waitFor(() => out.includes("got:hi"));
    await waitFor(() => err.includes("direct-stderr"));
    proc.endStdin();
    await waitFor(() => code !== undefined);
    expect(code).toBe(0);
    expect(proc.killed).toBe(false);
  }, 15_000);

  test("kill signals the child and marks the process killed", async () => {
    const dir = tempDir();
    const childScript = script(dir, "waiting-child.mjs", "setInterval(() => {}, 1000);\n");
    const child = spawn(process.execPath, [childScript], { stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    const proc = directRpcProcess(child);
    let code: number | null | undefined;
    proc.onClose((closeCode) => {
      code = closeCode;
    });
    expect(typeof proc.pid).toBe("number");
    proc.kill("SIGTERM");
    await waitFor(() => code !== undefined);
    expect(proc.killed).toBe(true);
  }, 15_000);
});

describe("terminal relay", () => {
  test("relays JSONL, status, typed input and stderr between parent and child", async () => {
    const dir = tempDir();
    const childScript = script(dir, "fake-child.mjs", FAKE_CHILD);
    const socketPath = path.join(dir, "s");
    const specPath = path.join(dir, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        socket: socketPath,
        label: "test-worker",
        task: "first line\ndo not show",
        command: process.execPath,
        args: [childScript],
        cwd: dir,
        env: { set: { PI_SUBAGENT: "1" }, unset: ["DROPPED"] },
      }),
    );

    const received: Array<Record<string, unknown>> = [];
    let peerSocket: net.Socket | null = null;
    const getPeer = (): net.Socket | null => peerSocket;
    const server = net.createServer((conn) => {
      peerSocket = conn;
      conn.setEncoding("utf8");
      let buffer = "";
      conn.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
          idx = buffer.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));

    let relayOut = "";
    let relayErr = "";
    const relay = spawn(process.execPath, [RELAY_PATH, specPath], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, DROPPED: "1" },
    });
    children.push(relay);
    relay.stdout.setEncoding("utf8");
    relay.stdout.on("data", (chunk: string) => {
      relayOut += chunk;
    });
    relay.stderr.setEncoding("utf8");
    relay.stderr.on("data", (chunk: string) => {
      relayErr += chunk;
    });
    const relayClosed = new Promise<number | null>((resolve) => relay.once("close", (code) => resolve(code)));

    await waitFor(() => getPeer());
    const peer = getPeer();
    if (!peer) throw new Error("relay did not connect");
    await waitFor(() => received.some((event) => event.__relay === "pid" && typeof event.pid === "number"));
    await waitFor(() => received.some((event) => event.type === "env"));
    const envEvent = received.find((event) => event.type === "env");
    expect(envEvent).toMatchObject({ subagent: "1", dropped: null });
    await waitFor(() => received.some((event) => event.__relay === "stderr"));
    expect(received.find((event) => event.__relay === "stderr")?.text).toContain("child-stderr-line");

    peer.write(`${JSON.stringify({ __relay: "mystery", value: 1 })}\n`);
    peer.write(`${JSON.stringify({ type: "prompt", message: "hello" })}\n`);
    await waitFor(() => received.some((event) => event.type === "extension_ui_request"));
    const promptTypes = received
      .filter((event) => typeof event.type === "string" && event.type !== "env")
      .map((event) => event.type);
    expect(promptTypes).toContain("agent_start");
    expect(promptTypes).toContain("message_update");
    expect(promptTypes).toContain("message_end");
    expect(promptTypes).toContain("tool_execution_start");
    expect(promptTypes).toContain("tool_execution_end");
    expect(received.some((event) => event.type === "unknown")).toBe(false);

    relay.stdin.write("steer me\n/model acme/m1\n/stop\n/model nope\n");
    await waitFor(() => received.some((event) => event.type === "seen" && event.kind === "steer"));
    expect(received.find((event) => event.type === "seen" && event.kind === "steer")?.message).toBe("steer me");
    await waitFor(() => received.some((event) => event.type === "seen" && event.kind === "set_model"));
    expect(received.find((event) => event.type === "seen" && event.kind === "set_model")).toMatchObject({
      provider: "acme",
      modelId: "m1",
    });
    await waitFor(() => received.some((event) => event.type === "seen" && event.kind === "abort"));

    peer.write(`${JSON.stringify({ type: "extension_ui_response", id: "q1", confirmed: true })}\n`);
    await waitFor(() => received.some((event) => event.type === "seen" && event.kind === "ui_response"));

    peer.write(`${JSON.stringify({ __relay: "end" })}\n`);
    await waitFor(() => received.some((event) => event.__relay === "exit"));
    expect(received.find((event) => event.__relay === "exit")?.code).toBe(0);
    peer.end();
    server.close();
    await relayClosed;
    expect(relayErr).toBe("");

    const marker = `\x1b]7501;state=`;
    const states: string[] = [];
    let rest = relayOut;
    let idx = rest.indexOf(marker);
    while (idx >= 0) {
      const start = idx + marker.length;
      let stop = start;
      while (stop < rest.length && rest[stop] !== ":" && rest[stop] !== "\x1b") stop++;
      states.push(rest.slice(start, stop));
      rest = rest.slice(stop);
      idx = rest.indexOf(marker);
    }
    expect(states).toEqual(["idle", "working", "blocked", "working", "done"]);
    expect(relayOut).toContain("subagent: test-worker");
    expect(relayOut).toContain("task:");
    expect(relayOut).toContain("first line");
    expect(relayOut).toContain("do not show");
    expect(relayOut).toContain("\x1b[2m\x1b[3mthinking-step\x1b[0m\nanswer:hello\nmore");
    expect(relayOut).not.toContain("answer:hello\n\nmore");
    expect(relayOut).toContain("\x1b[2m\x1b[3mdeep-plan\x1b[0m\ncut");
    expect(relayOut).toContain("\x1b[2m\x1b[3msecond-thought\n\x1b[0mnext");
    expect(relayOut).not.toContain("final:hello");
    expect(relayOut).not.toContain("final-second");
    expect(relayOut).not.toContain("stop: toolUse");
    expect(relayOut).not.toContain("stop: stop");
    expect(relayOut).not.toContain("stop: pending");
    expect(relayOut).toContain("stop: length");
    expect(relayOut).toContain("tool call: read");
    expect(relayOut).toContain('"path": "a"');
    expect(relayOut).toContain("tool result: read ERROR (3ms)");
    expect(relayOut).toContain("line");
    expect(relayOut).toContain("stderr: child-stderr-line");
    expect(relayOut).toContain("waiting for input: Allow run?");
    expect(relayOut).toContain("status: working");
    expect(relayOut).toContain("status: done");
    expect(relayOut).not.toContain("tool>");
    expect(relayOut).not.toContain("tool<");
    expect(relayOut).toContain("usage: /model provider/modelId");
    expect(relayOut).toContain("you: steer me");
    expect(relayOut).toContain("\x1b[36m");
    expect(relayOut).not.toContain("\x1b[2J");
  }, 15_000);

  test("prints full tool args, results and assistant text without clearing the screen", async () => {
    const dir = tempDir();
    const scripts = tempDir();
    const longArg = "x".repeat(300);
    const longAssistant = `assistant-${"a".repeat(300)}\nend of assistant`;
    const childScript = script(
      scripts,
      "long-child.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type !== "prompt") return;
  const longArg = "x".repeat(300);
  const assistant = "assistant-" + "a".repeat(300) + "\\nend of assistant";
  const rows = Array.from({ length: 40 }, (_, i) => "result-row-" + i);
  console.log(JSON.stringify({ type: "agent_start" }));
  console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: assistant } }));
  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final-copy" }], stopReason: "stop" } }));
  console.log(JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: longArg } }));
  console.log(JSON.stringify({ type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: rows.join("\\n") }] }, isError: false, durationMs: 7 }));
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  setTimeout(() => process.exit(0), 10);
});
`,
    );
    const socketPath = path.join(dir, "s");
    const specPath = path.join(dir, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        socket: socketPath,
        label: "long-worker",
        task: "long output task",
        command: process.execPath,
        args: [childScript],
        cwd: dir,
        env: {},
      }),
    );
    let peerSocket: net.Socket | null = null;
    const getPeer = (): net.Socket | null => peerSocket;
    const server = net.createServer((conn) => {
      peerSocket = conn;
      conn.setEncoding("utf8");
      conn.on("data", () => {});
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    let relayOut = "";
    const relay = spawn(process.execPath, [RELAY_PATH, specPath], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
    children.push(relay);
    relay.stdout?.setEncoding("utf8");
    relay.stdout?.on("data", (chunk: string) => {
      relayOut += chunk;
    });
    await waitFor(() => getPeer());
    const peer = getPeer();
    if (!peer) throw new Error("relay did not connect");
    peer.write(`${JSON.stringify({ type: "prompt", message: "go" })}\n`);
    await waitFor(() => relay.exitCode !== null || relay.signalCode !== null);
    peer.destroy();
    server.close();

    expect(relayOut).toContain(longArg);
    expect(relayOut).toContain(longAssistant);
    expect(relayOut).not.toContain("final-copy");
    expect((relayOut.match(/result-row-/g) ?? []).length).toBe(40);
    expect(relayOut).toContain("result-row-39");
    expect(relayOut).toContain("tool call: bash");
    expect(relayOut).not.toContain("\x1b[2J");
  }, 15_000);

  test("startRelayProcess connects, carries env diff, reports pid/stderr/stdout/close and cleans up", async () => {
    const dir = tempDir();
    const childScript = script(dir, "idle-child.mjs", IDLE_CHILD);
    let specPath = "";
    let relayProcess: ChildProcess | null = null;
    const launch = async (request: TerminalLaunchRequest) => {
      specPath = request.args[1] ?? "";
      expect(request.label).toMatch(/^worker-one-[0-9a-f]{4}$/);
      expect(request.cwd).toBe(dir);
      expect(request.command).toBe(process.execPath);
      relayProcess = spawn(process.execPath, [request.args[0], request.args[1]], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      children.push(relayProcess);
      return { terminal: "t-test" };
    };

    const proc = await startRelayProcess({
      agent: "Worker One",
      command: process.execPath,
      args: [childScript],
      cwd: dir,
      task: "work",
      envDiff: { set: { PI_SUBAGENT: "1" }, unset: [] },
      launch,
    });
    expect(typeof proc.pid).toBe("number");

    let stdout = "";
    let stderr = "";
    let closeCode: number | null | undefined;
    proc.onStdout((chunk) => {
      stdout += chunk;
    });
    proc.onStderr((chunk) => {
      stderr += chunk;
    });
    proc.onClose((code) => {
      closeCode = code;
    });

    proc.write({ type: "prompt", message: "hi" });
    await waitFor(() => stdout.includes("answer:hi"));
    await waitFor(() => stderr.includes("child-stderr-line"));

    proc.endStdin();
    await waitFor(() => closeCode !== undefined);
    expect(closeCode).toBe(0);
    expect(stdout).toContain("agent_settled");

    expect(fs.existsSync(path.dirname(specPath))).toBe(true);
    proc.dispose();
    expect(fs.existsSync(path.dirname(specPath))).toBe(false);
    await waitFor(() => relayProcess === null || relayProcess.exitCode !== null || relayProcess.signalCode !== null);
  }, 15_000);

  test("kill control terminates the child and reports close like a direct child", async () => {
    const dir = tempDir();
    const childScript = script(dir, "idle-child.mjs", IDLE_CHILD);
    let relayProcess: ChildProcess | null = null;
    const launch = async (request: TerminalLaunchRequest) => {
      relayProcess = spawn(process.execPath, [request.args[0], request.args[1]], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      children.push(relayProcess);
      return { terminal: "t-test" };
    };
    const proc = await startRelayProcess({
      agent: "worker",
      command: process.execPath,
      args: [childScript],
      cwd: dir,
      envDiff: { set: {}, unset: [] },
      launch,
    });
    let closeCode: number | null | undefined;
    proc.onClose((code) => {
      closeCode = code;
    });
    proc.kill("SIGTERM");
    await waitFor(() => closeCode !== undefined);
    expect(closeCode).toBe(0);
    proc.dispose();
    await waitFor(() => relayProcess === null || relayProcess.exitCode !== null || relayProcess.signalCode !== null);
  }, 15_000);

  test("dispose removes the temp dir when the relay keeps its socket open", async () => {
    const dir = tempDir();
    let specPath = "";
    let openSocket: net.Socket | null = null;
    const launch = async (request: TerminalLaunchRequest) => {
      specPath = request.args[1] ?? "";
      const spec = JSON.parse(fs.readFileSync(specPath, "utf8")) as { socket: string };
      const socket = net.createConnection(spec.socket);
      openSocket = socket;
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      socket.write(`${JSON.stringify({ __relay: "pid", pid: 9 })}\n`);
      return { terminal: "t-open" };
    };
    const proc = await startRelayProcess({
      agent: "worker",
      command: process.execPath,
      args: ["unused"],
      cwd: dir,
      envDiff: { set: {}, unset: [] },
      launch,
    });
    expect(proc.pid).toBe(9);
    expect(fs.existsSync(path.dirname(specPath))).toBe(true);
    proc.dispose();
    expect(fs.existsSync(path.dirname(specPath))).toBe(false);
    await waitFor(() => openSocket === null || openSocket.destroyed);
  });

  test("a failing launcher rejects and removes its temp directory", async () => {
    const dir = tempDir();
    let specPath = "";
    const launch = async (request: TerminalLaunchRequest) => {
      specPath = request.args[1] ?? "";
      throw new Error("boom");
    };
    await expect(
      startRelayProcess({
        agent: "worker",
        command: process.execPath,
        args: ["unused"],
        cwd: dir,
        envDiff: { set: {}, unset: [] },
        launch,
      }),
    ).rejects.toThrow("boom");
    expect(fs.existsSync(path.dirname(specPath))).toBe(false);
  });

  test("a relay that never reports a pid times out and kills its terminal", async () => {
    let killCalled = false;
    let conn: net.Socket | null = null;
    const launch = async (request: TerminalLaunchRequest) => {
      const spec = JSON.parse(fs.readFileSync(request.args[1], "utf8")) as { socket: string };
      const socket = net.createConnection(spec.socket);
      conn = socket;
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      return {
        terminal: "t9",
        kill: () => {
          killCalled = true;
        },
      };
    };
    await expect(
      startRelayProcess({
        agent: "worker",
        command: process.execPath,
        args: ["unused"],
        cwd: tempDir(),
        envDiff: { set: {}, unset: [] },
        pidTimeoutMs: 40,
        launch,
      }),
    ).rejects.toThrow("did not start its child");
    expect(killCalled).toBe(true);
    (conn as net.Socket | null)?.destroy();
  });

  test("parent disconnect kills the child and removes the relay temp files", async () => {
    const dir = tempDir();
    const scripts = tempDir();
    const childScript = script(scripts, "long-child.mjs", "setInterval(() => {}, 1000);\n");
    const socketPath = path.join(dir, "s");
    const specPath = path.join(dir, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        socket: socketPath,
        label: "long-worker",
        command: process.execPath,
        args: [childScript],
        cwd: dir,
        env: {},
      }),
    );
    const received: Array<Record<string, unknown>> = [];
    let peerSocket: net.Socket | null = null;
    const getPeer = (): net.Socket | null => peerSocket;
    const server = net.createServer((conn) => {
      peerSocket = conn;
      conn.setEncoding("utf8");
      let buffer = "";
      conn.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
          idx = buffer.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    const relay = spawn(process.execPath, [RELAY_PATH, specPath], { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    children.push(relay);
    await waitFor(() => getPeer());
    const peer = getPeer();
    if (!peer) throw new Error("relay did not connect");
    await waitFor(() => received.some((event) => event.__relay === "pid"));
    const childPid = received.find((event) => event.__relay === "pid")?.pid;
    expect(typeof childPid).toBe("number");
    peer.destroy();
    server.close();
    await waitFor(() => relay.exitCode !== null || relay.signalCode !== null);
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    const alive = (): boolean => {
      try {
        process.kill(childPid as number, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive());
  }, 15_000);

  test("a stderr tail without a newline reaches the parent exactly once", async () => {
    const dir = tempDir();
    const scripts = tempDir();
    const childScript = script(
      scripts,
      "tail-child.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type !== "prompt") return;
  console.log(JSON.stringify({ type: "agent_start" }));
  console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  process.stderr.write("tail-without-newline");
  setTimeout(() => process.exit(0), 10);
});
`,
    );
    const socketPath = path.join(dir, "s");
    const specPath = path.join(dir, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        socket: socketPath,
        label: "tail-worker",
        command: process.execPath,
        args: [childScript],
        cwd: dir,
        env: {},
      }),
    );
    const received: Array<Record<string, unknown>> = [];
    let peerSocket: net.Socket | null = null;
    const getPeer = (): net.Socket | null => peerSocket;
    const server = net.createServer((conn) => {
      peerSocket = conn;
      conn.setEncoding("utf8");
      let buffer = "";
      conn.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
          idx = buffer.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    const relay = spawn(process.execPath, [RELAY_PATH, specPath], { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    children.push(relay);
    await waitFor(() => getPeer());
    const peer = getPeer();
    if (!peer) throw new Error("relay did not connect");
    await waitFor(() => received.some((event) => event.__relay === "pid"));
    peer.write(`${JSON.stringify({ type: "prompt", message: "go" })}\n`);
    await waitFor(() => received.some((event) => event.__relay === "exit"));
    const stderr = received
      .filter((event) => event.__relay === "stderr")
      .map((event) => String(event.text))
      .join("");
    expect(stderr).toBe("tail-without-newline");
    peer.destroy();
    server.close();
    await waitFor(() => relay.exitCode !== null || relay.signalCode !== null);
  }, 15_000);

  test("a relay that cannot connect cleans up and exits", async () => {
    const dir = tempDir();
    const specPath = path.join(dir, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        socket: path.join(dir, "s"),
        connectTimeoutMs: 60,
        label: "no-parent",
        command: process.execPath,
        args: ["unused"],
        cwd: dir,
        env: {},
      }),
    );
    const relay = spawn(process.execPath, [RELAY_PATH, specPath], { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    children.push(relay);
    await waitFor(() => relay.exitCode !== null || relay.signalCode !== null);
    expect(relay.signalCode).toBeNull();
    expect(relay.exitCode ?? 0).toBeGreaterThan(0);
    expect(fs.existsSync(dir)).toBe(false);
  }, 15_000);

  test("a relay connects once the socket appears during its retry window", async () => {
    const dir = tempDir();
    const scripts = tempDir();
    const childScript = script(scripts, "idle-child.mjs", IDLE_CHILD);
    const socketPath = path.join(dir, "s");
    const specPath = path.join(dir, "spec.json");
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        socket: socketPath,
        connectTimeoutMs: 3000,
        label: "retry-worker",
        command: process.execPath,
        args: [childScript],
        cwd: dir,
        env: {},
      }),
    );
    const relay = spawn(process.execPath, [RELAY_PATH, specPath], { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    children.push(relay);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const received: Array<Record<string, unknown>> = [];
    let peerSocket: net.Socket | null = null;
    const getPeer = (): net.Socket | null => peerSocket;
    const server = net.createServer((conn) => {
      peerSocket = conn;
      conn.setEncoding("utf8");
      let buffer = "";
      conn.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
          idx = buffer.indexOf("\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    await waitFor(() => getPeer());
    const peer = getPeer();
    if (!peer) throw new Error("relay did not connect");
    await waitFor(() => received.some((event) => event.__relay === "pid"));
    peer.write(`${JSON.stringify({ __relay: "end" })}\n`);
    await waitFor(() => received.some((event) => event.__relay === "exit"));
    expect(received.find((event) => event.__relay === "exit")?.code).toBe(0);
    peer.destroy();
    server.close();
    await waitFor(() => relay.exitCode !== null || relay.signalCode !== null);
  }, 15_000);

  test("buffers stdout, stderr and exit received before listeners attach", async () => {
    const dir = tempDir();
    let earlySocket: net.Socket | null = null;
    const launch = async (request: TerminalLaunchRequest) => {
      const spec = JSON.parse(fs.readFileSync(request.args[1], "utf8")) as { socket: string };
      const socket = net.createConnection(spec.socket);
      earlySocket = socket;
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", () => resolve());
        socket.once("error", reject);
      });
      socket.write(
        `${JSON.stringify({ __relay: "pid", pid: 77 })}\n${JSON.stringify({ __relay: "stderr", text: "early-err\n" })}\n${JSON.stringify({ type: "early" })}\n${JSON.stringify({ __relay: "exit", code: 7 })}\n`,
      );
      return { terminal: "t-buf" };
    };
    const proc = await startRelayProcess({
      agent: "worker",
      command: process.execPath,
      args: ["unused"],
      cwd: dir,
      envDiff: { set: {}, unset: [] },
      launch,
    });
    expect(proc.pid).toBe(77);
    let out = "";
    let err = "";
    let code: number | null | undefined;
    proc.onStdout((chunk) => {
      out += chunk;
    });
    proc.onStderr((chunk) => {
      err += chunk;
    });
    proc.onClose((closeCode) => {
      code = closeCode;
    });
    expect(out).toContain(`${JSON.stringify({ type: "early" })}\n`);
    expect(err).toBe("early-err\n");
    expect(code).toBe(7);
    proc.dispose();
    (earlySocket as net.Socket | null)?.destroy();
  });

  test("abort during launch rejects with AbortError, cleans up and kills a late terminal", async () => {
    let specPath = "";
    let killCalled = false;
    let resolveLaunch: (result: { terminal: string; kill: () => void }) => void = () => {};
    const launch = (request: TerminalLaunchRequest) => {
      specPath = request.args[1] ?? "";
      return new Promise<{ terminal: string; kill: () => void }>((resolve) => {
        resolveLaunch = resolve;
      });
    };
    const controller = new AbortController();
    const promise = startRelayProcess({
      agent: "worker",
      command: process.execPath,
      args: ["unused"],
      cwd: tempDir(),
      envDiff: { set: {}, unset: [] },
      signal: controller.signal,
      launch,
    });
    await waitFor(() => specPath !== "");
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fs.existsSync(path.dirname(specPath))).toBe(false);
    resolveLaunch({
      terminal: "t-late",
      kill: () => {
        killCalled = true;
      },
    });
    await waitFor(() => killCalled);
  });

  test("an already-aborted signal rejects before launching", async () => {
    let launched = false;
    const controller = new AbortController();
    controller.abort();
    await expect(
      startRelayProcess({
        agent: "worker",
        command: process.execPath,
        args: ["unused"],
        cwd: tempDir(),
        envDiff: { set: {}, unset: [] },
        signal: controller.signal,
        launch: async () => {
          launched = true;
          return {};
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(launched).toBe(false);
  });

  test("a listen failure rejects without an unhandled rejection and cleans its temp dir", async () => {
    const dir = tempDir();
    const before = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("pi-terminal-relay-")));
    const originalListen = net.Server.prototype.listen;
    const listenError = Object.assign(new Error("listen failed"), { code: "EADDRINUSE" });
    (net.Server.prototype as unknown as { listen: unknown }).listen = function (this: net.Server) {
      process.nextTick(() => this.emit("error", listenError));
      return this;
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        startRelayProcess({
          agent: "worker",
          command: process.execPath,
          args: ["unused"],
          cwd: dir,
          envDiff: { set: {}, unset: [] },
          launch: async () => ({ terminal: "never" }),
        }),
      ).rejects.toThrow("listen failed");
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      const after = fs
        .readdirSync(os.tmpdir())
        .filter((name) => name.startsWith("pi-terminal-relay-") && !before.has(name));
      expect(after).toEqual([]);
    } finally {
      (net.Server.prototype as unknown as { listen: unknown }).listen = originalListen;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a launcher that never connects rejects on the connect timeout", async () => {
    let specPath = "";
    const launch = async (request: TerminalLaunchRequest) => {
      specPath = request.args[1] ?? "";
      return { terminal: "t-test" };
    };
    await expect(
      startRelayProcess({
        agent: "worker",
        command: process.execPath,
        args: ["unused"],
        cwd: tempDir(),
        envDiff: { set: {}, unset: [] },
        launch,
        connectTimeoutMs: 40,
      }),
    ).rejects.toThrow("did not connect");
    expect(fs.existsSync(path.dirname(specPath))).toBe(false);
  });
});
