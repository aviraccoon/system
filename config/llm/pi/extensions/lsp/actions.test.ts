import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { collectCodeActions, collectHovers, collectLocations, type QueryClient, runAction } from "./actions";
import { fileToUri, type LspClient, type ServerCapabilities } from "./client";
import { applyInboundEdit, syncOpenClients } from "./client-mgmt";
import type { DetectedServer } from "./servers";
import { clientKey, createState } from "./state";

function server(name: string): DetectedServer {
  return {
    name,
    config: { command: name, fileTypes: [".ts"], rootMarkers: [] },
    resolvedCommand: `/usr/bin/${name}`,
  };
}

function client(
  capabilities: ServerCapabilities,
  request: QueryClient["request"],
  diagnostics: QueryClient["diagnostics"] = new Map(),
): QueryClient {
  return { capabilities, pathMap: null, request, diagnostics };
}

const range = { start: { line: 2, character: 4 }, end: { line: 2, character: 4 } };

describe("collectLocations", () => {
  test("merges and dedupes locations from every capable server", async () => {
    const calls: string[] = [];
    const loc = (line: number) => ({
      uri: fileToUri("/x/a.ts"),
      range: { start: { line, character: 0 }, end: { line, character: 3 } },
    });
    const pairs = [
      {
        client: client({ definitionProvider: true }, async (method, params) => {
          calls.push(`${method}:${String((params as { textDocument: { uri: string } }).textDocument.uri)}`);
          return [loc(1), loc(2)];
        }),
        server: server("ts"),
      },
      {
        client: client({ definitionProvider: true }, async () => [loc(2), loc(3)]),
        server: server("fallow"),
      },
      {
        client: client({}, async () => [loc(99)]),
        server: server("biome"),
      },
    ];
    const locs = await collectLocations(pairs, "/x/a.ts", range.start, "textDocument/definition", "definitionProvider");
    expect(locs.map((l) => l.range.start.line)).toEqual([1, 2, 3]);
    expect(calls).toEqual([`textDocument/definition:${fileToUri("/x/a.ts")}`]);
  });

  test("uses each client's pathMap for request and response URIs", async () => {
    const map = { hostRoot: "/host", containerRoot: "/work", extra: [] };
    let requested = "";
    const pairs = [
      {
        client: {
          capabilities: { definitionProvider: true },
          pathMap: map,
          diagnostics: new Map(),
          request: async (_method: string, params: unknown) => {
            requested = (params as { textDocument: { uri: string } }).textDocument.uri;
            return [
              {
                uri: fileToUri("/work/a.ts"),
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
              },
            ];
          },
        },
        server: server("ts"),
      },
    ];
    const locs = await collectLocations(
      pairs,
      "/host/a.ts",
      range.start,
      "textDocument/definition",
      "definitionProvider",
    );
    expect(requested).toBe(fileToUri("/work/a.ts"));
    expect(locs[0].uri).toBe(fileToUri("/host/a.ts"));
  });

  test("passes extra request params and tolerates an error when another server answers", async () => {
    let seen: unknown;
    const pairs = [
      {
        client: client({ referencesProvider: true }, async () => {
          throw new Error("boom");
        }),
        server: server("bad"),
      },
      {
        client: client({ referencesProvider: true }, async (_method, params) => {
          seen = params;
          return [];
        }),
        server: server("good"),
      },
    ];
    const locs = await collectLocations(
      pairs,
      "/x/a.ts",
      range.start,
      "textDocument/references",
      "referencesProvider",
      {
        context: { includeDeclaration: true },
      },
    );
    expect(locs).toEqual([]);
    expect(seen).toMatchObject({ context: { includeDeclaration: true } });
  });

  test("throws when the only capable server fails", async () => {
    const pairs = [
      {
        client: client({ definitionProvider: true }, async () => {
          throw new Error("down");
        }),
        server: server("ts"),
      },
    ];
    await expect(
      collectLocations(pairs, "/x/a.ts", range.start, "textDocument/definition", "definitionProvider"),
    ).rejects.toThrow("down");
  });
});

describe("collectHovers", () => {
  test("collects hovers from every capable server with server names", async () => {
    const pairs = [
      {
        client: client({ hoverProvider: true }, async () => ({ contents: "ts type" })),
        server: server("ts"),
      },
      {
        client: client({ hoverProvider: true }, async () => ({
          contents: { kind: "markdown", value: "fallow hover" },
        })),
        server: server("fallow"),
      },
      {
        client: client({}, async () => ({ contents: "uncapable hover" })),
        server: server("biome"),
      },
    ];
    expect(await collectHovers(pairs, "/x/a.ts", range.start)).toEqual([
      { server: "ts", text: "ts type" },
      { server: "fallow", text: "fallow hover" },
    ]);
  });

  test("tolerates one failing server when another answers", async () => {
    const pairs = [
      {
        client: client({ hoverProvider: true }, async () => {
          throw new Error("boom");
        }),
        server: server("bad"),
      },
      {
        client: client({ hoverProvider: true }, async () => ({ contents: "good" })),
        server: server("good"),
      },
    ];
    expect(await collectHovers(pairs, "/x/a.ts", range.start)).toEqual([{ server: "good", text: "good" }]);
  });

  test("tolerates a failing server when another answers empty", async () => {
    const pairs = [
      {
        client: client({ hoverProvider: true }, async () => {
          throw new Error("boom");
        }),
        server: server("bad"),
      },
      {
        client: client({ hoverProvider: true }, async () => null),
        server: server("good"),
      },
    ];
    expect(await collectHovers(pairs, "/x/a.ts", range.start)).toEqual([]);
  });

  test("throws when the only capable server fails", async () => {
    const pairs = [
      {
        client: client({ hoverProvider: true }, async () => {
          throw new Error("down");
        }),
        server: server("ts"),
      },
    ];
    await expect(collectHovers(pairs, "/x/a.ts", range.start)).rejects.toThrow("down");
  });
});

describe("collectCodeActions", () => {
  test("merges actions from every capable server with ownership and range diagnostics", async () => {
    const diagnostics = new Map([
      [
        fileToUri("/x/a.ts"),
        [
          {
            range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } },
            message: "fallow finding",
          },
          {
            range: { start: { line: 9, character: 0 }, end: { line: 9, character: 5 } },
            message: "far away",
          },
        ],
      ],
    ]);
    const seenContexts: unknown[] = [];
    const pairs = [
      {
        client: client(
          { codeActionProvider: true },
          async (_method, params) => {
            seenContexts.push((params as { context: unknown }).context);
            return [{ title: "Remove unused declaration" }];
          },
          diagnostics,
        ),
        server: server("ts"),
      },
      {
        client: client({ codeActionProvider: true }, async () => [{ title: "Remove unused export" }]),
        server: server("fallow"),
      },
      {
        client: client({}, async () => [{ title: "Uncapable action" }]),
        server: server("biome"),
      },
    ];
    const owned = await collectCodeActions(pairs, "/x/a.ts", range);
    expect(owned.map((entry) => [entry.server.name, entry.action.title])).toEqual([
      ["ts", "Remove unused declaration"],
      ["fallow", "Remove unused export"],
    ]);
    expect(seenContexts).toEqual([
      {
        diagnostics: [
          {
            range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } },
            message: "fallow finding",
          },
        ],
      },
    ]);
  });

  test("tolerates a failing server when another returns actions, and retries a kind-filtered query", async () => {
    const calls: Array<string | undefined> = [];
    const pairs = [
      {
        client: client({ codeActionProvider: true }, async () => {
          throw new Error("boom");
        }),
        server: server("bad"),
      },
      {
        client: client({ codeActionProvider: true }, async (_method, params) => {
          const only = (params as { context?: { only?: string[] } }).context?.only;
          calls.push(only?.join(","));
          return only ? [{ title: "Quick fix" }] : [];
        }),
        server: server("fallow"),
      },
    ];
    const owned = await collectCodeActions(pairs, "/x/a.ts", range);
    expect(owned.map((entry) => entry.action.title)).toEqual(["Quick fix"]);
    expect(calls).toEqual([undefined, "quickfix,refactor,source"]);
  });

  test("tolerates a failing server when another returns no actions", async () => {
    const pairs = [
      {
        client: client({ codeActionProvider: true }, async () => {
          throw new Error("boom");
        }),
        server: server("bad"),
      },
      {
        client: client({ codeActionProvider: true }, async () => []),
        server: server("good"),
      },
    ];
    expect(await collectCodeActions(pairs, "/x/a.ts", range)).toEqual([]);
  });

  test("throws when every capable server fails", async () => {
    const pairs = [
      {
        client: client({ codeActionProvider: true }, async () => {
          throw new Error("down");
        }),
        server: server("ts"),
      },
      {
        client: client({ codeActionProvider: true }, async () => {
          throw new Error("second");
        }),
        server: server("fallow"),
      },
    ];
    await expect(collectCodeActions(pairs, "/x/a.ts", range)).rejects.toThrow("down");
  });
});

function runClient(
  name: string,
  capabilities: ServerCapabilities,
  request: LspClient["request"],
): { client: LspClient; notifies: Array<{ method: string; params: unknown }> } {
  const notifies: Array<{ method: string; params: unknown }> = [];
  const client = {
    name,
    capabilities,
    pathMap: null,
    openFiles: new Map<string, number>(),
    diagnostics: new Map(),
    diagnosticsVersion: 0,
    pullDiagnostics: false,
    dead: false,
    request,
    notify: (method: string, params?: unknown) => {
      notifies.push({ method, params });
    },
    shutdown: async () => {},
  } as unknown as LspClient;
  return { client, notifies };
}

function makeRunState(
  dir: string,
  specs: Array<{ name: string; capabilities: ServerCapabilities; request: LspClient["request"] }>,
): {
  state: ReturnType<typeof createState>;
  clients: Map<string, { client: LspClient; notifies: Array<{ method: string; params: unknown }> }>;
} {
  const state = createState({ notify: () => {}, setStatus: () => {} });
  state.currentCwd = dir;
  const clients = new Map<string, { client: LspClient; notifies: Array<{ method: string; params: unknown }> }>();
  for (const spec of specs) {
    const fake = runClient(spec.name, spec.capabilities, spec.request);
    const ds: DetectedServer = {
      name: spec.name,
      config: { command: spec.name, fileTypes: [".ts"], rootMarkers: [] },
      resolvedCommand: `/usr/bin/${spec.name}`,
    };
    state.detectedServers.push(ds);
    state.clients.set(clientKey(spec.name, dir), fake.client);
    clients.set(spec.name, fake);
  }
  return { state, clients };
}

function tempFixture(
  content = "export function foo(): number {\n  return 1;\n}\nexport function caller(): number {\n  return foo();\n}\n",
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsp-actions-"));
  fs.writeFileSync(path.join(dir, "a.ts"), content);
  return dir;
}

describe("runAction multi-server", () => {
  test("incoming queries a server that omits callHierarchyProvider", async () => {
    const dir = tempFixture();
    const abs = path.join(dir, "a.ts");
    const uri = fileToUri(abs);
    const selectionRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } };
    const item = { name: "foo", kind: 12, uri, range: selectionRange, selectionRange };
    const caller = { name: "caller", kind: 12, uri, range: selectionRange, selectionRange };
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async (method) => {
          if (method === "textDocument/prepareCallHierarchy") return [item];
          if (method === "callHierarchy/incomingCalls") {
            return [
              {
                from: caller,
                fromRanges: [{ start: { line: 4, character: 9 }, end: { line: 4, character: 12 } }],
              },
            ];
          }
          return null;
        },
      },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1, symbol: "foo" }, dir);
    expect(out).toContain("Found 1 callers");
    expect(out).toContain("caller");
  });

  test("incoming tolerates a failing server when another answers no definition", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "bad",
        capabilities: {},
        request: async () => {
          throw new Error("boom");
        },
      },
      {
        name: "good",
        capabilities: {},
        request: async () => [],
      },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1 }, dir);
    expect(out).toContain("No callable definition found");
    expect(out).not.toContain("LSP error");
  });

  test("incoming ignores unsupported-method rejections", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async () => {
          throw new Error("LSP error: (-32601) Method not found");
        },
      },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1 }, dir);
    expect(out).toContain("No callable definition found");
    expect(out).not.toContain("LSP error");
  });

  test("incoming reports the failing server when no server answers", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "fallow",
        capabilities: {},
        request: async () => {
          throw new Error("boom");
        },
      },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1 }, dir);
    expect(out).toContain("LSP error (fallow): boom");
  });

  test("symbols falls through after a timeout and uses the next server", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { documentSymbolProvider: true },
        request: async () => {
          throw new Error("timed out");
        },
      },
      {
        name: "fallow",
        capabilities: { documentSymbolProvider: true },
        request: async () => [
          {
            name: "foo",
            kind: 12,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
          },
        ],
      },
    ]);
    const out = await runAction(state, { action: "symbols", file: "a.ts" }, dir);
    expect(out).toContain("Symbols in a.ts:");
    expect(out).toContain("foo");
    expect(state.coldServers.has("ts")).toBe(true);
  });

  test("symbols throws when every server fails", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { documentSymbolProvider: true },
        request: async () => {
          throw new Error("boom");
        },
      },
    ]);
    const out = await runAction(state, { action: "symbols", file: "a.ts" }, dir);
    expect(out).toContain("LSP error (ts): boom");
  });

  test("symbols tolerates a failing server when another answers empty", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { documentSymbolProvider: true },
        request: async () => {
          throw new Error("boom");
        },
      },
      {
        name: "fallow",
        capabilities: { documentSymbolProvider: true },
        request: async () => [],
      },
    ]);
    const out = await runAction(state, { action: "symbols", file: "a.ts" }, dir);
    expect(out).toBe("No symbols found");
  });

  test("hover labels blocks from every server", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { hoverProvider: true },
        request: async () => ({ contents: "ts type" }),
      },
      {
        name: "fallow",
        capabilities: { hoverProvider: true },
        request: async () => ({ contents: { kind: "markdown", value: "fallow hover" } }),
      },
    ]);
    const out = await runAction(state, { action: "hover", file: "a.ts", line: 1 }, dir);
    expect(out).toContain("[ts]\nts type");
    expect(out).toContain("[fallow]\nfallow hover");
  });

  test("hover reports the failing server", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async () => null,
      },
      {
        name: "fallow",
        capabilities: { hoverProvider: true },
        request: async () => {
          throw new Error("boom");
        },
      },
    ]);
    const out = await runAction(state, { action: "hover", file: "a.ts", line: 1 }, dir);
    expect(out).toContain("LSP error (fallow): boom");
  });

  test("rename applies the first successful edit and syncs every server", async () => {
    const dir = tempFixture("export const foo = 1;\n");
    const abs = path.join(dir, "a.ts");
    const { state, clients } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { renameProvider: true },
        request: async () => {
          throw new Error("boom");
        },
      },
      {
        name: "fallow",
        capabilities: { renameProvider: true },
        request: async () => ({
          changes: {
            [fileToUri(abs)]: [
              {
                range: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } },
                newText: "bar",
              },
            ],
          },
        }),
      },
    ]);
    const out = await runAction(state, { action: "rename", file: "a.ts", line: 1, new_name: "bar" }, dir);
    expect(out).toContain('Renamed to "bar"');
    expect(fs.readFileSync(abs, "utf-8")).toContain("export const bar = 1;");
    for (const name of ["ts", "fallow"]) {
      expect(clients.get(name)?.notifies.some((n) => n.method === "textDocument/didChange")).toBe(true);
    }
  });

  test("rename reports a failure only when no server answers", async () => {
    const dir = tempFixture("export const foo = 1;\n");
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { renameProvider: true },
        request: async () => {
          throw new Error("boom");
        },
      },
      {
        name: "fallow",
        capabilities: { renameProvider: true },
        request: async () => null,
      },
    ]);
    const out = await runAction(state, { action: "rename", file: "a.ts", line: 1, new_name: "bar" }, dir);
    expect(out).toContain("Rename failed");
    expect(out).not.toContain("LSP error");
  });

  test("incoming reports an empty result when prepare finds a definition but no callers", async () => {
    const dir = tempFixture();
    const abs = path.join(dir, "a.ts");
    const uri = fileToUri(abs);
    const selectionRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } };
    const item = { name: "foo", kind: 12, uri, range: selectionRange, selectionRange };
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async (method) => (method === "textDocument/prepareCallHierarchy" ? [item] : []),
      },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1, symbol: "foo" }, dir);
    expect(out).toContain("No callers found");
  });

  test("incoming reports a failure when the calls request rejects", async () => {
    const dir = tempFixture();
    const abs = path.join(dir, "a.ts");
    const uri = fileToUri(abs);
    const selectionRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } };
    const item = { name: "foo", kind: 12, uri, range: selectionRange, selectionRange };
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async (method) => {
          if (method === "textDocument/prepareCallHierarchy") return [item];
          throw new Error("calls down");
        },
      },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1, symbol: "foo" }, dir);
    expect(out).toContain("LSP error (ts): calls down");
  });

  test("incoming dedupes callers across servers and counts the unique list", async () => {
    const dir = tempFixture();
    const abs = path.join(dir, "a.ts");
    const uri = fileToUri(abs);
    const selectionRange = { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } };
    const item = { name: "foo", kind: 12, uri, range: selectionRange, selectionRange };
    const caller = { name: "callerFn", kind: 12, uri, range: selectionRange, selectionRange };
    const request: LspClient["request"] = async (method) => {
      if (method === "textDocument/prepareCallHierarchy") return [item];
      if (method === "callHierarchy/incomingCalls") {
        return [
          {
            from: caller,
            fromRanges: [{ start: { line: 4, character: 9 }, end: { line: 4, character: 12 } }],
          },
        ];
      }
      return null;
    };
    const { state } = makeRunState(dir, [
      { name: "ts", capabilities: {}, request },
      { name: "fallow", capabilities: {}, request },
    ]);
    const out = await runAction(state, { action: "incoming", file: "a.ts", line: 1, symbol: "foo" }, dir);
    expect(out).toContain("Found 1 callers");
    expect(out.match(/callerFn/g)?.length).toBe(1);
  });

  test("symbols skips a server without documentSymbolProvider", async () => {
    const dir = tempFixture();
    let tsRequests = 0;
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async () => {
          tsRequests++;
          return [{ name: "sentinel", kind: 12 }];
        },
      },
      {
        name: "fallow",
        capabilities: { documentSymbolProvider: true },
        request: async () => [
          {
            name: "foo",
            kind: 12,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
          },
        ],
      },
    ]);
    const out = await runAction(state, { action: "symbols", file: "a.ts" }, dir);
    expect(out).toContain("foo");
    expect(out).not.toContain("sentinel");
    expect(tsRequests).toBe(0);
  });

  test("symbols reports indexing when the only server times out", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { documentSymbolProvider: true },
        request: async () => {
          throw new Error("timed out");
        },
      },
    ]);
    const out = await runAction(state, { action: "symbols", file: "a.ts" }, dir);
    expect(out).toContain("is still indexing a.ts");
    expect(state.coldServers.has("ts")).toBe(true);
  });

  test("symbol resolution skips servers without documentSymbolProvider", async () => {
    const dir = tempFixture();
    const abs = path.join(dir, "a.ts");
    let tsDocumentSymbolCalls = 0;
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async (method) => {
          if (method === "textDocument/documentSymbol") tsDocumentSymbolCalls++;
          return null;
        },
      },
      {
        name: "fallow",
        capabilities: { documentSymbolProvider: true, definitionProvider: true },
        request: async (method) => {
          if (method === "textDocument/documentSymbol") {
            return [
              {
                name: "foo",
                kind: 12,
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
                selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } },
              },
            ];
          }
          if (method === "textDocument/definition") {
            return [
              { uri: fileToUri(abs), range: { start: { line: 0, character: 16 }, end: { line: 0, character: 19 } } },
            ];
          }
          return null;
        },
      },
    ]);
    const out = await runAction(state, { action: "definition", file: "a.ts", symbol: "foo" }, dir);
    expect(tsDocumentSymbolCalls).toBe(0);
    expect(out).toContain("via semantic");
  });

  test("symbols falls through an empty first server to the next", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { documentSymbolProvider: true },
        request: async () => [],
      },
      {
        name: "fallow",
        capabilities: { documentSymbolProvider: true },
        request: async () => [
          {
            name: "fromSecond",
            kind: 12,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
          },
        ],
      },
    ]);
    const out = await runAction(state, { action: "symbols", file: "a.ts" }, dir);
    expect(out).toContain("Symbols in a.ts:");
    expect(out).toContain("fromSecond");
  });

  test("rename falls through an empty edit to a later server", async () => {
    const dir = tempFixture("export const foo = 1;\n");
    const abs = path.join(dir, "a.ts");
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { renameProvider: true },
        request: async () => ({}),
      },
      {
        name: "fallow",
        capabilities: { renameProvider: true },
        request: async () => ({
          changes: {
            [fileToUri(abs)]: [
              { range: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } }, newText: "bar" },
            ],
          },
        }),
      },
    ]);
    const out = await runAction(state, { action: "rename", file: "a.ts", line: 1, new_name: "bar" }, dir);
    expect(out).toContain('Renamed to "bar"');
    expect(fs.readFileSync(abs, "utf-8")).toContain("export const bar = 1;");
  });

  test("rename skips a server without renameProvider", async () => {
    const dir = tempFixture("export const foo = 1;\n");
    const abs = path.join(dir, "a.ts");
    const edit = (name: string) => ({
      changes: {
        [fileToUri(abs)]: [
          { range: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } }, newText: name },
        ],
      },
    });
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: {},
        request: async () => edit("wrong"),
      },
      {
        name: "fallow",
        capabilities: { renameProvider: true },
        request: async () => edit("bar"),
      },
    ]);
    const out = await runAction(state, { action: "rename", file: "a.ts", line: 1, new_name: "bar" }, dir);
    expect(out).toContain('Renamed to "bar"');
    expect(fs.readFileSync(abs, "utf-8")).toContain("export const bar = 1;");
  });

  test("rename reports a failure when every capable server fails", async () => {
    const dir = tempFixture("export const foo = 1;\n");
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { renameProvider: true },
        request: async () => {
          throw new Error("boom");
        },
      },
      {
        name: "fallow",
        capabilities: { renameProvider: true },
        request: async () => {
          throw new Error("second");
        },
      },
    ]);
    const out = await runAction(state, { action: "rename", file: "a.ts", line: 1, new_name: "bar" }, dir);
    expect(out).toContain("LSP error (ts): boom");
  });

  test("syncOpenClients syncs the owner and open live clients only", async () => {
    const dir = tempFixture();
    const abs = path.join(dir, "a.ts");
    const { state, clients } = makeRunState(dir, [
      { name: "ts", capabilities: {}, request: async () => null },
      { name: "fallow", capabilities: {}, request: async () => null },
      { name: "biome", capabilities: {}, request: async () => null },
      { name: "dead", capabilities: {}, request: async () => null },
    ]);
    const owner = clients.get("ts")?.client;
    const open = clients.get("fallow")?.client;
    const closed = clients.get("biome")?.client;
    const dead = clients.get("dead")?.client;
    if (!owner || !open || !closed || !dead) throw new Error("missing fake clients");
    open.openFiles.set(fileToUri(abs), 1);
    dead.dead = true;
    dead.openFiles.set(fileToUri(abs), 1);
    await syncOpenClients(state, owner, abs);
    expect(clients.get("ts")?.notifies.map((n) => n.method)).toContain("textDocument/didOpen");
    expect(clients.get("fallow")?.notifies.map((n) => n.method)).toContain("textDocument/didChange");
    expect(clients.get("biome")?.notifies).toEqual([]);
    expect(clients.get("dead")?.notifies).toEqual([]);
  });

  test("applyInboundEdit syncs open clients and records applied paths", async () => {
    const dir = tempFixture("export const foo = 1;\n");
    const abs = path.join(dir, "a.ts");
    const { state, clients } = makeRunState(dir, [
      { name: "ts", capabilities: {}, request: async () => null },
      { name: "fallow", capabilities: {}, request: async () => null },
      { name: "dead", capabilities: {}, request: async () => null },
    ]);
    const owner = clients.get("ts")?.client;
    const open = clients.get("fallow")?.client;
    const dead = clients.get("dead")?.client;
    if (!owner || !open || !dead) throw new Error("missing fake clients");
    open.openFiles.set(fileToUri(abs), 1);
    dead.dead = true;
    dead.openFiles.set(fileToUri(abs), 1);
    const ok = await applyInboundEdit(state, owner, dir, {
      changes: {
        [fileToUri(abs)]: [
          { range: { start: { line: 0, character: 13 }, end: { line: 0, character: 16 } }, newText: "bar" },
        ],
      },
    });
    expect(ok).toBe(true);
    expect(fs.readFileSync(abs, "utf-8")).toContain("export const bar = 1;");
    expect(clients.get("ts")?.notifies.map((n) => n.method)).toContain("textDocument/didOpen");
    expect(clients.get("fallow")?.notifies.map((n) => n.method)).toContain("textDocument/didChange");
    expect(clients.get("dead")?.notifies).toEqual([]);
    expect(state.lastServerAppliedPaths).toEqual(["a.ts"]);
  });

  test("codeActionApply reports the owning server when executeCommand fails", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { codeActionProvider: true },
        request: async (method) => (method === "textDocument/codeAction" ? [] : null),
      },
      {
        name: "fallow",
        capabilities: { codeActionProvider: true },
        request: async (method) => {
          if (method === "textDocument/codeAction") {
            return [{ title: "Move file", command: { command: "move", arguments: [] } }];
          }
          throw new Error("cmd down");
        },
      },
    ]);
    const out = await runAction(state, { action: "codeActionApply", file: "a.ts", line: 1, name: "Move file" }, dir);
    expect(out).toContain("LSP error (fallow): cmd down");
  });

  test("codeActionApply applies a declarative edit on the owning server and reports its file failures", async () => {
    const dir = tempFixture();
    const missing = path.join(dir, "missing.ts");
    const { state } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { codeActionProvider: true },
        request: async (method) => (method === "textDocument/codeAction" ? [] : null),
      },
      {
        name: "fallow",
        capabilities: { codeActionProvider: true },
        request: async () => [
          {
            title: "Edit missing",
            edit: {
              changes: {
                [fileToUri(missing)]: [
                  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "x" },
                ],
              },
            },
          },
        ],
      },
    ]);
    const out = await runAction(state, { action: "codeActionApply", file: "a.ts", line: 1, name: "Edit missing" }, dir);
    expect(out).toContain("LSP error (fallow):");
  });

  test("codeAction omits the server tag when only one server lists actions", async () => {
    const dir = tempFixture();
    const { state } = makeRunState(dir, [
      {
        name: "fallow",
        capabilities: { codeActionProvider: true },
        request: async () => [{ title: "Remove unused export" }],
      },
    ]);
    const out = await runAction(state, { action: "codeAction", file: "a.ts", line: 1 }, dir);
    expect(out).toContain("Remove unused export");
    expect(out).not.toContain("(fallow)");
  });

  test("codeAction lists and resolves on the owning server, then syncs every server", async () => {
    const dir = tempFixture("export function unused(): number { return 1; }\nexport const used = 1;\n");
    const abs = path.join(dir, "a.ts");
    let resolvedBy = "";
    const { state, clients } = makeRunState(dir, [
      {
        name: "ts",
        capabilities: { codeActionProvider: true },
        request: async (method) => {
          if (method === "textDocument/codeAction") return [{ title: "Organize imports" }];
          if (method === "codeAction/resolve") resolvedBy = "ts";
          return null;
        },
      },
      {
        name: "fallow",
        capabilities: { codeActionProvider: true },
        request: async (method) => {
          if (method === "textDocument/codeAction") return [{ title: "Remove unused export", data: { id: 1 } }];
          if (method === "codeAction/resolve") {
            resolvedBy = "fallow";
            return {
              title: "Remove unused export",
              edit: {
                changes: {
                  [fileToUri(abs)]: [
                    {
                      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
                      newText: "",
                    },
                  ],
                },
              },
            };
          }
          return null;
        },
      },
    ]);
    const listed = await runAction(state, { action: "codeAction", file: "a.ts", line: 1 }, dir);
    expect(listed).toContain("Remove unused export");
    expect(listed).toContain("(fallow)");
    const applied = await runAction(
      state,
      { action: "codeActionApply", file: "a.ts", line: 1, name: "Remove unused export" },
      dir,
    );
    expect(applied).toContain('Applied "Remove unused export"');
    expect(resolvedBy).toBe("fallow");
    expect(fs.readFileSync(abs, "utf-8")).not.toContain("export function unused");
    for (const name of ["ts", "fallow"]) {
      expect(clients.get(name)?.notifies.some((n) => n.method === "textDocument/didChange")).toBe(true);
    }
  });
});
