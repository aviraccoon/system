import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHarness, type Harness } from "../shared/testing/session-harness";

// model-roles captures getAgentDir() at import. Point it at an empty agent dir so
// the worker resolves no role target and the fake pi child runs without model args.
const rolesDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-index-roles-"));
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = rolesDir;
const { default: subagentExtension } = await import("./index");
if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
else process.env.PI_CODING_AGENT_DIR = savedAgentDir;

const FAKE_PI = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const answer = () => ({
  role: "assistant",
  content: [{ type: "text", text: "fake answer PI_SUBAGENT=" + (process.env.PI_SUBAGENT ?? "unset") + " PI_BASH_SANDBOX=" + (process.env.PI_BASH_SANDBOX ?? "unset") }],
  stopReason: "stop",
});
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") {
    console.log(JSON.stringify({ type: "response", command: "get_state", success: true, data: { sessionFile: "/tmp/fake-pi-session" } }));
  } else if (cmd.type === "prompt") {
    const message = answer();
    console.log(JSON.stringify({ type: "agent_start" }));
    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working" } }));
    console.log(JSON.stringify({ type: "message_end", message }));
    console.log(JSON.stringify({ type: "agent_end", messages: [message], willRetry: false, stats: { inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.001, contextTokens: 5 } }));
    console.log(JSON.stringify({ type: "agent_settled", aborted: false }));
  } else if (cmd.type === "abort") {
    console.log(JSON.stringify({ type: "response", command: "abort", success: true }));
  }
});
rl.on("close", () => setTimeout(() => process.exit(0), 10));
`;

const HC_LAUNCH = `#!/bin/sh
printf '%s\\n' "$@" >> "$HC_TEST_LOG"
if [ "$1" = "kill" ]; then exit 0; fi
shift 9
"$1" "$2" "$3" </dev/null >/dev/null 2>&1 &
printf '{"address":"t-fake"}\\n'
`;

const HC_FAIL = `#!/bin/sh
printf '%s\\n' "$@" >> "$HC_TEST_LOG"
echo boom >&2
exit 1
`;

const HC_HANG = `#!/bin/sh
printf '%s\\n' "$@" >> "$HC_TEST_LOG"
exec sleep 30
`;

const RESPONSES = [
  {
    toolCalls: [
      {
        name: "subagent",
        arguments: { spec: { instructions: "Act as the fake worker." }, task: "do the work", journal: "none" },
      },
    ],
  },
  { text: "done" },
];

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(() => fs.rmSync(rolesDir, { recursive: true, force: true }));

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-index-"));
  dirs.push(dir);
  return dir;
}

function script(dir: string, name: string, body: string, mode = 0o644): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode });
  return file;
}

class EnvGuard {
  private saved = new Map<string, string | undefined>();

  set(key: string, value: string | undefined): void {
    if (!this.saved.has(key)) this.saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  restore(): void {
    for (const [key, value] of this.saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    this.saved.clear();
  }
}

function argv1Guard(scriptPath: string): () => void {
  const previous = process.argv[1];
  process.argv[1] = scriptPath;
  return () => {
    process.argv[1] = previous;
  };
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type ToolResult = { content?: Array<{ type?: string; text?: string }>; details?: { results?: unknown[] } };

function debugLogText(): string {
  try {
    return fs.readFileSync(`/tmp/pi-subagent-debug/debug-${process.pid}.log`, "utf8");
  } catch {
    return "";
  }
}

describe("subagent terminal transport", () => {
  test("runs the worker in an hc terminal when the hc backend is selected", async () => {
    const dir = tempDir();
    const fakePi = script(dir, "fake-pi.mjs", FAKE_PI);
    const log = path.join(dir, "hc.log");
    const fakeHc = script(dir, "hc", HC_LAUNCH, 0o755);
    const env = new EnvGuard();
    env.set("PI_TERMINAL_BACKEND", "hc");
    env.set("PI_HC_BIN", fakeHc);
    env.set("HC_TEST_LOG", log);
    env.set("PI_BASH_SANDBOX", "parent-sandbox");
    const restoreArgv = argv1Guard(fakePi);
    let harness: Harness | undefined;
    try {
      harness = await createHarness({
        cwd: dir,
        extensions: [subagentExtension],
        tools: ["subagent"],
        responses: RESPONSES,
      });
      await harness.run("dispatch the worker");

      const results = harness.toolResults();
      expect(results).toHaveLength(1);
      expect(results[0]?.isError).toBe(false);
      const result = results[0]?.result as ToolResult | undefined;
      const text = JSON.stringify(result);
      expect(text).toContain("fake answer PI_SUBAGENT=1 PI_BASH_SANDBOX=unset");
      expect(text).toContain("/tmp/fake-pi-session");
      expect(debugLogText()).toMatch(/"agent":"worker"[^\n]*"transport":"hc"/);

      const args = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(args[0]).toBe("run");
      expect(args.slice(1, 5)).toEqual(["--json", "--bg", "--rm", "--no-notify"]);
      expect(args[5]).toBe("--name");
      expect(args[6]).toMatch(/^worker-[0-9a-f]{4}$/);
      expect(args[7]).toBe("--cwd");
      expect(args[8]).toBe(dir);
      expect(args[9]).toBe(process.execPath);
      expect(args[10]).toMatch(/terminal-relay\.ts$/);
      const specPath = args[11] ?? "";
      expect(specPath).toMatch(/pi-terminal-relay-.*\/spec\.json$/);
      // The relay leaves temp cleanup on normal exit to the parent's finally dispose.
      expect(fs.existsSync(path.dirname(specPath))).toBe(false);
    } finally {
      await harness?.cleanup();
      restoreArgv();
      env.restore();
    }
  }, 20_000);

  test("spawns directly when PI_TERMINAL_BACKEND is off", async () => {
    const dir = tempDir();
    const fakePi = script(dir, "fake-pi.mjs", FAKE_PI);
    const log = path.join(dir, "hc.log");
    const fakeHc = script(dir, "hc", HC_LAUNCH, 0o755);
    const env = new EnvGuard();
    env.set("PI_TERMINAL_BACKEND", "off");
    env.set("PI_HC_BIN", fakeHc);
    env.set("HC_TEST_LOG", log);
    env.set("PI_BASH_SANDBOX", "parent-sandbox");
    const restoreArgv = argv1Guard(fakePi);
    let harness: Harness | undefined;
    try {
      harness = await createHarness({
        cwd: dir,
        extensions: [subagentExtension],
        tools: ["subagent"],
        responses: RESPONSES,
      });
      await harness.run("dispatch the worker");

      const results = harness.toolResults();
      expect(results).toHaveLength(1);
      expect(results[0]?.isError).toBe(false);
      const text = JSON.stringify(results[0]?.result);
      expect(text).toContain("fake answer PI_SUBAGENT=1 PI_BASH_SANDBOX=unset");
      expect(debugLogText()).toMatch(/"agent":"worker"[^\n]*"transport":"direct"/);
      expect(fs.existsSync(log)).toBe(false);
    } finally {
      await harness?.cleanup();
      restoreArgv();
      env.restore();
    }
  }, 20_000);

  test("turns an hc launch failure into a spawn-failed tool result and cleans its temp dir", async () => {
    const dir = tempDir();
    const fakePi = script(dir, "fake-pi.mjs", FAKE_PI);
    const log = path.join(dir, "hc.log");
    const fakeHc = script(dir, "hc", HC_FAIL, 0o755);
    const env = new EnvGuard();
    env.set("PI_TERMINAL_BACKEND", "hc");
    env.set("PI_HC_BIN", fakeHc);
    env.set("HC_TEST_LOG", log);
    const restoreArgv = argv1Guard(fakePi);
    let harness: Harness | undefined;
    try {
      harness = await createHarness({
        cwd: dir,
        extensions: [subagentExtension],
        tools: ["subagent"],
        responses: RESPONSES,
      });
      await harness.run("dispatch the worker");

      const results = harness.toolResults();
      expect(results).toHaveLength(1);
      expect(results[0]?.isError).toBe(true);
      const result = results[0]?.result as ToolResult | undefined;
      const text = JSON.stringify(result);
      expect(text).toContain("spawn failed");
      expect(text).toContain("boom");
      const failed = result?.details?.results?.[0] as { exitCode?: number; errorMessage?: string } | undefined;
      expect(failed?.exitCode).toBe(1);
      expect(failed?.errorMessage).toContain("spawn failed: hc run failed");
      expect(debugLogText()).toMatch(/spawnError[^\n]*"agent":"worker","transport":"hc"/);

      const args = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(fs.existsSync(path.dirname(args.at(-1) ?? ""))).toBe(false);
    } finally {
      await harness?.cleanup();
      restoreArgv();
      env.restore();
    }
  }, 20_000);

  test("aborting while hc launches returns an aborted result promptly and cleans up", async () => {
    const dir = tempDir();
    const fakePi = script(dir, "fake-pi.mjs", FAKE_PI);
    const log = path.join(dir, "hc.log");
    const fakeHc = script(dir, "hc", HC_HANG, 0o755);
    const env = new EnvGuard();
    env.set("PI_TERMINAL_BACKEND", "hc");
    env.set("PI_HC_BIN", fakeHc);
    env.set("HC_TEST_LOG", log);
    const restoreArgv = argv1Guard(fakePi);
    let harness: Harness | undefined;
    let run: Promise<void> | undefined;
    try {
      harness = await createHarness({
        cwd: dir,
        extensions: [subagentExtension],
        tools: ["subagent"],
        responses: RESPONSES,
      });
      run = harness.run("dispatch the worker");
      await waitFor(() => fs.existsSync(log));
      await harness.session.abort();
      await run.catch(() => {});

      const ended = harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "subagent");
      expect(ended).toBeDefined();
      const text = JSON.stringify(ended?.result ?? "");
      expect(text).toContain("aborted by the user");
      expect(text).not.toContain("spawn failed");
      const failed = (ended?.result as ToolResult | undefined)?.details?.results?.[0] as
        | { stopReason?: string }
        | undefined;
      expect(failed?.stopReason).toBe("aborted");

      const args = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(fs.existsSync(path.dirname(args.at(-1) ?? ""))).toBe(false);
    } finally {
      await run?.catch(() => {});
      await harness?.cleanup();
      restoreArgv();
      env.restore();
    }
  }, 20_000);
});
