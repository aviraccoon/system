/**
 * Runs inside a terminal as a subagent's program: hosts the pi RPC child, relays
 * JSONL commands and events over a Unix socket to the parent extension, reports
 * state through OSC 7501, and writes an append-only ANSI-styled transcript for the
 * terminal manager's peek/preview. It does not resolve the run or decide outcomes;
 * the parent does. Nothing here is terminal-manager specific.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import net from "node:net";
import * as path from "node:path";
import readline from "node:readline";

interface RelaySpec {
  socket: string;
  connectTimeoutMs?: number;
  label?: string;
  task?: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: { set?: Record<string, string>; unset?: string[] };
}

interface RelayEvent {
  type?: string;
  [key: string]: unknown;
}

interface AssistantContentPart {
  type?: string;
  text?: string;
  thinking?: string;
}

interface AssistantMessage {
  role?: string;
  content?: AssistantContentPart[];
  stopReason?: string;
}

const specPath = process.argv[2];
if (!specPath) {
  console.error("usage: terminal-relay.ts <spec.json>");
  process.exit(2);
}

const spec = JSON.parse(fs.readFileSync(specPath, "utf8")) as RelaySpec;
try {
  fs.unlinkSync(specPath);
} catch {
  /* the parent or an earlier read already removed it */
}
const { socket: socketPath, label, task } = spec;
const command = spec.command;
const args = Array.isArray(spec.args) ? spec.args : [];

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const MAGENTA = "\x1b[35m";

let streamedText = "";
let streamedThinking = "";
let activeBlock: "text" | "thinking" | null = null;
let status = "idle";
let child: ChildProcess | null = null;
let sock: net.Socket | null = null;
let childExited = false;
let finishing = false;

function styled(codes: string, text: string): string {
  return `${codes}${text}${RESET}`;
}

function writeLine(text = ""): void {
  process.stdout.write(`${text}\n`);
}

function writeIndented(text: string, codes = ""): void {
  if (text === "") {
    writeLine(styled(DIM, "  (empty)"));
    return;
  }
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  for (const line of body.split("\n")) writeLine(codes ? `${codes}  ${line}${RESET}` : `  ${line}`);
}

function sendControl(obj: Record<string, unknown>): void {
  if (sock?.writable) sock.write(`${JSON.stringify(obj)}\n`);
}

function writeStatus(state: string, note = ""): void {
  status = state;
  let seq = `\x1b]7501;state=${state}:app=pi`;
  if (note) seq += `:msg=${Buffer.from(note, "utf8").toString("base64")}`;
  seq += "\x1b\\";
  process.stdout.write(seq);
}

function emitStatus(state: string, note = ""): void {
  writeStatus(state, note);
  const color = state === "blocked" ? YELLOW : state === "done" ? GREEN : DIM;
  writeLine(styled(color, `status: ${state}${note ? ` (${note})` : ""}`));
}

function writeHeader(): void {
  writeLine(styled(`${BOLD}${CYAN}`, `subagent: ${label || command}`));
  if (task) {
    writeLine(styled(DIM, "task:"));
    writeIndented(String(task));
  }
  writeLine(styled(DIM, "-".repeat(72)));
}

function formatArgs(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function showStderrLine(line: string): void {
  if (!line.trim()) return;
  writeLine(styled(DIM, `stderr: ${line}`));
}

function writeContentPart(part: AssistantContentPart): void {
  if (part.type === "text" && part.text) {
    process.stdout.write(part.text.endsWith("\n") ? part.text : `${part.text}\n`);
  } else if (part.type === "thinking" && part.thinking) {
    process.stdout.write(`${DIM}${ITALIC}${part.thinking}${RESET}${part.thinking.endsWith("\n") ? "" : "\n"}`);
  }
}

function onMessageStart(ev: RelayEvent): void {
  const m = ev.message as AssistantMessage | undefined;
  if (m?.role === "assistant") {
    streamedText = "";
    streamedThinking = "";
    activeBlock = null;
  }
}

function onMessageUpdate(ev: RelayEvent): void {
  const a = ev.assistantMessageEvent as { type?: string; delta?: string } | undefined;
  if (!a?.delta) return;
  const kind = a.type === "text_delta" ? "text" : a.type === "thinking_delta" ? "thinking" : null;
  if (!kind) return;
  if (activeBlock && activeBlock !== kind) {
    const previous = activeBlock === "thinking" ? streamedThinking : streamedText;
    if (previous && !previous.endsWith("\n")) writeLine();
  }
  activeBlock = kind;
  if (kind === "text") {
    streamedText += a.delta;
    process.stdout.write(a.delta);
  } else {
    streamedThinking += a.delta;
    process.stdout.write(`${DIM}${ITALIC}${a.delta}${RESET}`);
  }
}

function finishStreamed(): void {
  const current = activeBlock === "thinking" ? streamedThinking : streamedText;
  if (current && !current.endsWith("\n")) writeLine();
}

function onMessageEnd(ev: RelayEvent): void {
  const m = ev.message as AssistantMessage | undefined;
  if (m?.role !== "assistant") return;
  if (!streamedText && !streamedThinking) {
    for (const part of m.content ?? []) writeContentPart(part);
  }
  finishStreamed();
  streamedText = "";
  streamedThinking = "";
  activeBlock = null;
  const quiet = !m.stopReason || ["stop", "pending", "toolUse"].includes(m.stopReason);
  if (!quiet) writeLine(styled(YELLOW, `stop: ${m.stopReason}`));
}

function toolResultText(ev: RelayEvent): string {
  const res = (ev.result ?? {}) as { content?: Array<{ type?: string; text?: string }> };
  if (!Array.isArray(res.content)) return formatArgs(res);
  return res.content.map((c) => (c.type === "text" ? (c.text ?? "") : formatArgs(c))).join("\n");
}

function onToolStart(ev: RelayEvent): void {
  writeLine();
  writeLine(styled(`${BOLD}${CYAN}`, `tool call: ${String(ev.toolName)}`));
  writeIndented(formatArgs(ev.args), DIM);
}

function onToolEnd(ev: RelayEvent): void {
  const failed = Boolean(ev.isError);
  const duration = ev.durationMs == null ? "" : ` (${String(ev.durationMs)}ms)`;
  writeLine(
    styled(`${BOLD}${failed ? RED : CYAN}`, `tool result: ${String(ev.toolName)}${failed ? " ERROR" : ""}${duration}`),
  );
  writeIndented(toolResultText(ev));
}

function onUiRequest(ev: RelayEvent): void {
  if (!["confirm", "select", "input", "editor"].includes(String(ev.method))) return;
  const title = String(ev.title || ev.method);
  writeStatus("blocked", title.split("\n")[0]);
  writeLine(styled(YELLOW, `waiting for input: ${title}`));
}

function onAgentSettled(ev: RelayEvent): void {
  const aborted = Boolean(ev.aborted);
  writeStatus(aborted ? "idle" : "done");
  writeLine(styled(aborted ? YELLOW : GREEN, aborted ? "status: aborted" : "status: done"));
}

const eventHandlers: Record<string, (ev: RelayEvent) => void> = {
  agent_start: () => {
    streamedText = "";
    streamedThinking = "";
    activeBlock = null;
    emitStatus("working");
  },
  message_start: onMessageStart,
  message_update: onMessageUpdate,
  message_end: onMessageEnd,
  tool_execution_start: onToolStart,
  tool_execution_end: onToolEnd,
  extension_ui_request: onUiRequest,
  extension_error: (ev) => writeLine(styled(RED, `extension error: ${formatArgs(ev)}`)),
  response: (ev) => {
    if (!ev.success) writeLine(styled(RED, `rpc error (${String(ev.command)}): ${String(ev.error)}`));
  },
  agent_end: (ev) => {
    if (ev.willRetry) writeLine(styled(YELLOW, "agent will retry"));
  },
  agent_settled: onAgentSettled,
};

function handleEvent(ev: RelayEvent): void {
  if (ev.type) eventHandlers[ev.type]?.(ev);
}

function connectSocket(connectTimeoutMs: number): Promise<net.Socket> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const candidate = net.createConnection(socketPath);
      let settled = false;
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        candidate.destroy();
        if (Date.now() - started > connectTimeoutMs) reject(err);
        else setTimeout(attempt, 100);
      };
      candidate.once("error", onError);
      candidate.once("connect", () => {
        settled = true;
        candidate.off("error", onError);
        resolve(candidate);
      });
    };
    attempt();
  });
}

function cleanupFiles(): void {
  try {
    fs.unlinkSync(socketPath);
  } catch {
    /* already gone */
  }
  try {
    fs.rmdirSync(path.dirname(specPath));
  } catch {
    /* parent cleanup or extra files remain */
  }
}

const connectTimeoutMs = typeof spec.connectTimeoutMs === "number" ? spec.connectTimeoutMs : 15000;
const socket = await connectSocket(connectTimeoutMs).catch((error: unknown) => {
  cleanupFiles();
  throw error;
});
sock = socket;
let sockBuf = "";
socket.setEncoding("utf8");
socket.on("error", () => {});
socket.on("data", (chunk: string) => {
  sockBuf += chunk;
  let idx = sockBuf.indexOf("\n");
  while (idx >= 0) {
    const line = sockBuf.slice(0, idx);
    sockBuf = sockBuf.slice(idx + 1);
    handleParentLine(line);
    idx = sockBuf.indexOf("\n");
  }
});
socket.on("close", () => {
  cleanupFiles();
  if (!child || childExited) {
    process.exit(0);
  }
  try {
    child.kill("SIGTERM");
  } catch {
    /* the child is already gone */
  }
  setTimeout(() => {
    try {
      child?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    process.exit(0);
  }, 2000);
});

interface ParentLine {
  __relay?: unknown;
  type?: unknown;
  signal?: unknown;
}

function parseParentLine(line: string): ParentLine | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as ParentLine;
  } catch {
    /* forwarded as a plain line below */
  }
  return null;
}

function sendToChild(line: string): void {
  if (child && !childExited) child.stdin?.write(`${line}\n`);
}

function killChild(signal: string): void {
  if (!child || childExited) return;
  try {
    child.kill(signal as NodeJS.Signals);
  } catch {
    /* already gone */
  }
}

function applyRelayControl(obj: ParentLine): void {
  if (obj.__relay === "end" && child && !childExited) child.stdin?.end();
  if (obj.__relay === "kill") killChild(typeof obj.signal === "string" ? obj.signal : "SIGTERM");
}

function handleParentLine(line: string): void {
  if (!line.trim()) return;
  const obj = parseParentLine(line);
  if (obj && typeof obj.__relay === "string") {
    applyRelayControl(obj);
    return;
  }
  if (obj?.type === "extension_ui_response" && status === "blocked") emitStatus("working");
  sendToChild(line);
}

const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(spec.env?.set ?? {}) };
for (const key of spec.env?.unset ?? []) delete childEnv[key];

const proc = spawn(command, args, {
  cwd: spec.cwd,
  stdio: ["pipe", "pipe", "pipe"],
  env: childEnv,
});
child = proc;
proc.stdin?.on("error", () => {});
sendControl({ __relay: "pid", pid: proc.pid ?? null });

let outBuf = "";
proc.stdout?.setEncoding("utf8");
proc.stdout?.on("data", (chunk: string) => {
  outBuf += chunk;
  let idx = outBuf.indexOf("\n");
  while (idx >= 0) {
    const line = outBuf.slice(0, idx);
    outBuf = outBuf.slice(idx + 1);
    if (line.trim()) {
      if (sock?.writable) sock.write(`${line}\n`);
      try {
        handleEvent(JSON.parse(line) as RelayEvent);
      } catch {
        /* non-JSON child output stays out of the protocol */
      }
    }
    idx = outBuf.indexOf("\n");
  }
});

let errBuf = "";
proc.stderr?.setEncoding("utf8");
proc.stderr?.on("data", (chunk: string) => {
  sendControl({ __relay: "stderr", text: chunk });
  errBuf += chunk;
  let idx = errBuf.indexOf("\n");
  while (idx >= 0) {
    const line = errBuf.slice(0, idx);
    errBuf = errBuf.slice(idx + 1);
    if (line.trim()) showStderrLine(line);
    idx = errBuf.indexOf("\n");
  }
});

function finish(code: number, signal: string | null): void {
  if (finishing) return;
  finishing = true;
  childExited = true;
  if (outBuf.trim()) {
    if (sock?.writable) sock.write(`${outBuf.trim()}\n`);
    try {
      handleEvent(JSON.parse(outBuf.trim()) as RelayEvent);
    } catch {
      /* ignore */
    }
  }
  if (errBuf.trim()) showStderrLine(errBuf.trim());
  writeLine(styled(DIM, `child exited code=${code} signal=${signal ?? ""}`));
  sendControl({ __relay: "exit", code, signal });
  if (sock) {
    sock.end(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  } else {
    process.exit(0);
  }
}

proc.on("error", (err: Error) => {
  sendControl({ __relay: "stderr", text: `spawn: ${err.message}\n` });
  writeLine(styled(RED, `spawn error: ${err.message}`));
  finish(1, null);
});
proc.on("close", (code, signal) => finish(code ?? 0, signal));

type TerminalCommand = { cmd: Record<string, unknown> } | { usage: string };

function terminalCommand(text: string): TerminalCommand {
  if (text === "/abort" || text === "/stop") return { cmd: { type: "abort" } };
  if (!text.startsWith("/model ")) return { cmd: { type: "steer", message: text } };
  const ref = text.slice(7).trim();
  const slash = ref.indexOf("/");
  if (slash <= 0) return { usage: "usage: /model provider/modelId" };
  return { cmd: { type: "set_model", provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) } };
}

function handleTerminalInput(raw: string): void {
  const text = raw.trim();
  if (!text) return;
  if (!child || childExited || !child.stdin?.writable) {
    writeLine(styled(YELLOW, `ignored (child exited): ${text}`));
    return;
  }
  const parsed = terminalCommand(text);
  if ("usage" in parsed) {
    writeLine(styled(RED, parsed.usage));
    return;
  }
  writeLine(styled(MAGENTA, `you: ${text}`));
  child.stdin.write(`${JSON.stringify(parsed.cmd)}\n`);
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", handleTerminalInput);

writeHeader();
writeStatus("idle");
