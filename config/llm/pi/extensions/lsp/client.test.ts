import { afterEach, describe, expect, jest, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createClient,
  type Diagnostic,
  detectLanguageId,
  diagnosticsFromPullReport,
  fileToUri,
  findProjectRoot,
  type LspClient,
  type RootMarker,
  syncFile,
} from "./client";
import { getClientAt, rootForServer } from "./client-mgmt";
import type { DetectedServer } from "./servers";
import type { EngineState } from "./state";
import { createState } from "./state";

/** The typescript server's tiers: a project file first, a package manifest second. */
const TIERS: RootMarker[] = [["tsconfig.json", "jsconfig.json"], "package.json"];

describe("detectLanguageId", () => {
  test("maps fallow-supported extensions", () => {
    expect(detectLanguageId("a.mts")).toBe("typescript");
    expect(detectLanguageId("a.cts")).toBe("typescript");
    expect(detectLanguageId("a.gts")).toBe("typescript");
    expect(detectLanguageId("a.gjs")).toBe("javascript");
    expect(detectLanguageId("a.vue")).toBe("vue");
    expect(detectLanguageId("a.svelte")).toBe("svelte");
    expect(detectLanguageId("a.astro")).toBe("astro");
    expect(detectLanguageId("a.mdx")).toBe("mdx");
    expect(detectLanguageId("a.graphql")).toBe("graphql");
    expect(detectLanguageId("a.gql")).toBe("graphql");
    expect(detectLanguageId("a.sass")).toBe("sass");
    expect(detectLanguageId("a.html")).toBe("html");
    expect(detectLanguageId("a.css")).toBe("css");
    expect(detectLanguageId("a.scss")).toBe("scss");
    expect(detectLanguageId("a.less")).toBe("less");
  });
});

describe("findProjectRoot", () => {
  test("finds root with Cargo.toml marker", () => {
    // We know the system repo has a flake.nix
    const result = findProjectRoot(import.meta.path, ["flake.nix"]);
    // Should find some ancestor with flake.nix (or null if none)
    // The test file lives in the lsp extension dir which is under the system repo
    if (result) {
      expect(fs.existsSync(path.join(result, "flake.nix"))).toBe(true);
    }
  });

  test("returns null when no markers found", () => {
    // Use a path deep in /tmp where no Cargo.toml exists
    const result = findProjectRoot("/tmp/nonexistent/deep/file.ts", ["Cargo.toml"]);
    expect(result).toBeNull();
  });

  test("finds nearest root with marker", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const nested = path.join(tmpRoot, "a", "b", "c");
    fs.mkdirSync(nested, { recursive: true });
    // Place marker at tmpRoot/a/
    fs.writeFileSync(path.join(tmpRoot, "a", "Cargo.toml"), "");
    // Place marker at tmpRoot/ too (should NOT be returned since a/ is nearer)
    fs.writeFileSync(path.join(tmpRoot, "Cargo.toml"), "");

    const testFile = path.join(nested, "main.rs");
    fs.writeFileSync(testFile, "");

    const result = findProjectRoot(testFile, ["Cargo.toml"]);
    expect(result).toBe(path.join(tmpRoot, "a"));

    // Cleanup
    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("checks multiple markers", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const nested = path.join(tmpRoot, "src");
    fs.mkdirSync(nested, { recursive: true });
    // Place a package.json marker
    fs.writeFileSync(path.join(tmpRoot, "package.json"), "{}");

    const testFile = path.join(nested, "index.ts");
    fs.writeFileSync(testFile, "");

    // Should find root via package.json
    const result = findProjectRoot(testFile, ["package.json", "tsconfig.json"]);
    expect(result).toBe(tmpRoot);

    // Should NOT find root if looking for wrong markers
    const noResult = findProjectRoot(testFile, ["Cargo.toml", "go.mod"]);
    expect(noResult).toBeNull();

    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("the default strategy takes the nearest marker", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const packageDir = path.join(tmpRoot, "packages", "acme");
    const srcDir = path.join(packageDir, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(packageDir, "package.json"), "{}");
    const testFile = path.join(srcDir, "index.ts");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS)).toBe(packageDir);

    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("the markers strategy lets a project file outrank a nearer marker", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const packageDir = path.join(tmpRoot, "packages", "acme");
    const srcDir = path.join(packageDir, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(packageDir, "package.json"), "{}");
    const testFile = path.join(srcDir, "index.ts");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS, "markers")).toBe(tmpRoot);

    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("a tier holds equivalent markers, so a nearer jsconfig beats a farther tsconfig", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const jsDir = path.join(tmpRoot, "packages", "ui");
    fs.mkdirSync(path.join(jsDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(jsDir, "jsconfig.json"), "{}");
    const testFile = path.join(jsDir, "src", "app.js");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS, "markers")).toBe(jsDir);

    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("the markers walk stops at the checkout", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const repo = path.join(outside, "acme");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(outside, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(repo, "package.json"), "{}");
    const testFile = path.join(repo, "src", "index.ts");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS, "markers")).toBe(repo);

    fs.rmSync(outside, { recursive: true });
  });

  test("the default strategy walks past the checkout", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const repo = path.join(outside, "acme");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(outside, "tsconfig.json"), "{}");
    const testFile = path.join(repo, "src", "index.ts");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS)).toBe(outside);

    fs.rmSync(outside, { recursive: true });
  });

  test("outside a repository the walk still reaches a marker above the file", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    fs.mkdirSync(path.join(tmpRoot, "acme", "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "tsconfig.json"), "{}");
    const testFile = path.join(tmpRoot, "acme", "src", "index.ts");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS, "markers")).toBe(tmpRoot);

    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("falls through to the weaker marker when no project file exists above it", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const packageDir = path.join(tmpRoot, "packages", "acme");
    fs.mkdirSync(path.join(packageDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(packageDir, "package.json"), "{}");
    const testFile = path.join(packageDir, "src", "index.ts");
    fs.writeFileSync(testFile, "");

    expect(findProjectRoot(testFile, TIERS, "markers")).toBe(packageDir);

    fs.rmSync(tmpRoot, { recursive: true });
  });

  test("handles file at root marker directory itself", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    fs.writeFileSync(path.join(tmpRoot, "Cargo.toml"), "");

    const testFile = path.join(tmpRoot, "main.rs");
    fs.writeFileSync(testFile, "");

    const result = findProjectRoot(testFile, ["Cargo.toml"]);
    expect(result).toBe(tmpRoot);

    fs.rmSync(tmpRoot, { recursive: true });
  });
});

describe("rootForServer", () => {
  test("passes the server's strategy through to the walk", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-test-"));
    const packageDir = path.join(tmpRoot, "packages", "acme");
    fs.mkdirSync(path.join(packageDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "tsconfig.json"), "{}");
    fs.writeFileSync(path.join(packageDir, "package.json"), "{}");
    const testFile = path.join(packageDir, "src", "index.ts");
    fs.writeFileSync(testFile, "");
    const state = { currentCwd: tmpRoot } as unknown as EngineState;
    const server = {
      name: "ts",
      resolvedCommand: "tsc",
      config: {
        command: "tsc",
        fileTypes: [".ts"],
        rootMarkers: TIERS,
        rootStrategy: "markers",
      },
    } as unknown as DetectedServer;

    expect(rootForServer(state, server, testFile)).toBe(tmpRoot);
    expect(rootForServer(state, { ...server, config: { ...server.config, rootStrategy: undefined } }, testFile)).toBe(
      packageDir,
    );

    fs.rmSync(tmpRoot, { recursive: true });
  });
});

describe("diagnosticsFromPullReport", () => {
  const diag = (msg: string): Diagnostic => ({
    message: msg,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  });

  test("full report returns its items", () => {
    const items = [diag("a"), diag("b")];
    expect(diagnosticsFromPullReport({ kind: "full", items })).toEqual(items);
  });

  test("unchanged report returns null (keep current diagnostics)", () => {
    expect(diagnosticsFromPullReport({ kind: "unchanged", resultId: "x" })).toBeNull();
  });

  test("malformed payloads return null", () => {
    expect(diagnosticsFromPullReport(null)).toBeNull();
    expect(diagnosticsFromPullReport("nope")).toBeNull();
    expect(diagnosticsFromPullReport({ items: "not-an-array" })).toBeNull();
  });

  test("non-diagnostic items are filtered out", () => {
    const items = [diag("ok"), { nope: true }, null];
    expect(diagnosticsFromPullReport({ kind: "full", items })).toEqual([diag("ok")]);
  });
});

describe("createClient initialize failures", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-client-"));
    dirs.push(dir);
    return dir;
  }

  function makeServer(dir: string, name: string, script: string, interpreter = "/bin/sh"): void {
    const binDir = path.join(dir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    const bin = path.join(binDir, name);
    fs.writeFileSync(bin, `#!${interpreter}\n${script}\n`);
    fs.chmodSync(bin, 0o755);
  }

  async function startError(dir: string, command: string, timeoutMs: number): Promise<Error> {
    try {
      await createClient("fake", { command, fileTypes: [".txt"], rootMarkers: [] }, dir, null, { timeoutMs });
    } catch (err) {
      return err as Error;
    }
    throw new Error("createClient unexpectedly succeeded");
  }

  function waitForFile(file: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let watcher: fs.FSWatcher | undefined;
      const check = () => {
        if (!fs.existsSync(file)) return;
        watcher?.close();
        resolve();
      };
      watcher = fs.watch(path.dirname(file), check);
      watcher.on("error", reject);
      check();
    });
  }

  const fakeLspScript = `
let buffer = "";
function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
}
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  while (true) {
    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");
    if (headerEnd === -1) break;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buffer.slice(0, headerEnd));
    if (!match) break;
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (Buffer.byteLength(buffer.slice(start), "utf8") < length) break;
    const body = buffer.slice(start, start + length);
    buffer = buffer.slice(start + length);
    const msg = JSON.parse(body);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    else if (msg.method === "shutdown") send({ jsonrpc: "2.0", id: msg.id, result: null });
    else if (msg.method === "exit") process.exit(0);
  }
});
`;

  async function startFakeClient(dir: string) {
    makeServer(dir, "fake-lsp", fakeLspScript, "/usr/bin/env node");
    return createClient("fake", { command: "fake-lsp", fileTypes: [".txt"], rootMarkers: [] }, dir, null, {
      timeoutMs: 5000,
    });
  }

  test("fails immediately on exit during initialize with exit code and stderr", async () => {
    const dir = makeDir();
    makeServer(dir, "fake-lsp", 'echo "error: missing component" >&2\nexit 7');
    const started = Date.now();
    const error = await startError(dir, "fake-lsp", 5000);
    expect(error.message).toContain("exited during initialize (exit code 7)");
    expect(error.message).toContain("error: missing component");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("fails immediately on signal during initialize with signal name and stderr", async () => {
    const dir = makeDir();
    makeServer(dir, "fake-lsp", 'echo "killed mid-start" >&2\nkill -TERM $$');
    const started = Date.now();
    const error = await startError(dir, "fake-lsp", 5000);
    expect(error.message).toContain("exited during initialize (signal SIGTERM)");
    expect(error.message).toContain("killed mid-start");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("fails immediately when the server cannot be spawned", async () => {
    const dir = makeDir();
    const binDir = path.join(dir, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    const bin = path.join(binDir, "fake-lsp");
    fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(bin, 0o644);
    const started = Date.now();
    const error = await startError(dir, "fake-lsp", 5000);
    expect(error.message).toContain("failed to spawn");
    expect(error.message).not.toContain("stderr tail");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("initialize timeout includes stderr and kills the server", async () => {
    const dir = makeDir();
    const pidFile = path.join(dir, "server.pid");
    makeServer(dir, "fake-lsp", `echo "still starting" >&2\necho $$ > "${pidFile}"\nexec sleep 5`);
    // Fake timers hold the initialize timeout until the fake server has written
    // its stderr and pid: under load process startup can outlast the timeout.
    jest.useFakeTimers();
    let error: Error;
    try {
      const started = startError(dir, "fake-lsp", 500);
      await waitForFile(pidFile);
      // The server wrote stderr before the pid file; let the pipe read land.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(500);
      error = await started;
    } finally {
      jest.useRealTimers();
    }
    expect(error.message).toContain("LSP request timed out: initialize (0.5s)");
    expect(error.message).toContain("still starting");
    const pid = Number(fs.readFileSync(pidFile, "utf-8").trim());
    expect(Number.isInteger(pid)).toBe(true);
    const deadline = Date.now() + 2000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(alive).toBe(false);
  });

  test("successful initialize returns a live client", async () => {
    const dir = makeDir();
    const client = await startFakeClient(dir);
    expect(client.dead).toBe(false);
    expect(client.capabilities).toEqual({});
    await client.shutdown();
    expect(client.dead).toBe(true);
  });

  test("post-startup process error marks the client dead and rejects pending requests", async () => {
    const dir = makeDir();
    const client = await startFakeClient(dir);
    const pending = client.request("workspace/symbol", { query: "x" }, 500);
    client.proc.emit("error", new Error("transport failed"));
    let error: Error | undefined;
    try {
      await pending;
    } catch (err) {
      error = err as Error;
    }
    expect(error?.message).toContain("LSP client shut down");
    expect(client.dead).toBe(true);
    client.proc.kill();
  });

  test("inbound workspace/applyEdit syncs another open client through getClientAt", async () => {
    const dir = makeDir();
    const file = path.join(dir, "a.ts");
    fs.writeFileSync(file, "export const foo = 1;\n");
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const uri = fileToUri(file);
    const script = `
let buffer = "";
let sent = false;
function send(msg) {
  const body = JSON.stringify(msg);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
}
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  while (true) {
    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");
    if (headerEnd === -1) break;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buffer.slice(0, headerEnd));
    if (!match) break;
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (Buffer.byteLength(buffer.slice(start), "utf8") < length) break;
    const body = buffer.slice(start, start + length);
    buffer = buffer.slice(start + length);
    const msg = JSON.parse(body);
    if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    else if (msg.method === "textDocument/didOpen" && !sent) {
      sent = true;
      send({
        jsonrpc: "2.0",
        id: 77,
        method: "workspace/applyEdit",
        params: {
          edit: {
            changes: {
              ${JSON.stringify(uri)}: [
                { range: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } }, newText: "bar" },
              ],
            },
          },
        },
      });
    } else if (msg.method === "shutdown") send({ jsonrpc: "2.0", id: msg.id, result: null });
    else if (msg.method === "exit") process.exit(0);
  }
});
`;
    const bin = path.join(binDir, "fake-lsp");
    fs.writeFileSync(bin, `#!/usr/bin/env node\n${script}\n`);
    fs.chmodSync(bin, 0o755);
    fs.mkdirSync(path.join(dir, ".lsp"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".lsp", "fallow.json"), JSON.stringify({ _command: bin, _args: [] }));

    const state = createState({ notify: () => {}, setStatus: () => {} });
    state.currentCwd = dir;
    const notifies: Array<{ method: string; params: unknown }> = [];
    const other = {
      name: "ts",
      capabilities: {},
      pathMap: null,
      dead: false,
      openFiles: new Map([[uri, 1]]),
      diagnostics: new Map(),
      notify: (method: string, params?: unknown) => {
        notifies.push({ method, params });
      },
      request: async () => null,
      shutdown: async () => {},
    } as unknown as LspClient;
    state.clients.set("ts::fake", other);

    const owner = await getClientAt(state, "fallow", dir);
    if (!owner) throw new Error("getClientAt returned null");
    try {
      await syncFile(owner, file);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !fs.readFileSync(file, "utf-8").includes("bar")) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.readFileSync(file, "utf-8")).toContain("export const bar = 1;");
      expect(notifies.some((n) => n.method === "textDocument/didChange")).toBe(true);
    } finally {
      await owner.shutdown();
    }
  });

  test("post-startup process exit marks the client dead and rejects pending requests", async () => {
    const dir = makeDir();
    const client = await startFakeClient(dir);
    const pending = client.request("workspace/symbol", { query: "x" }, 1000);
    client.proc.kill();
    let error: Error | undefined;
    try {
      await pending;
    } catch (err) {
      error = err as Error;
    }
    expect(error?.message).toContain("LSP client shut down");
    expect(client.dead).toBe(true);
  });
});
