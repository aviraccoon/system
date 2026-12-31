/**
 * The `lsp` tool's action implementations.
 *
 * `runAction` is the execute switch of the tool: status, workspace symbol
 * search, restart, and the file-based actions (diagnostics, definition,
 * type_definition, implementation, references, incoming, outgoing, hover,
 * symbols, rename, codeAction, codeActionApply). It returns plain strings —
 * the harness adapter wraps them in its own result format (pi: `text()`).
 * This is the portability seam: any harness can reuse these actions.
 * Pure engine logic — see state.ts for the shared state.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { formatCallerLocation } from "./callers";
import {
  type CallHierarchyIncomingCall,
  type CallHierarchyOutgoingCall,
  type CodeAction,
  type DocumentSymbol,
  fileToUri,
  type Hover,
  incomingCalls,
  type Location,
  LSP_REQUEST_TIMEOUT_MS,
  type LspClient,
  openFile,
  outgoingCalls,
  type Position,
  prepareCallHierarchy,
  type SymbolInformation,
  serverUriFor,
  syncFile,
  translateLocationUri,
  translateWorkspaceEdit,
  uriToFile,
  type WorkspaceEdit,
} from "./client";
import { getClientAt, getClientForFile, getClientsForFile, restartAllClients } from "./client-mgmt";
import { getDiagnosticsForFile } from "./diagnostics";
import {
  applyWorkspaceEdit,
  extractHoverText,
  formatDocumentSymbol,
  formatLocation,
  formatLocationWithContext,
  formatSymbolInformation,
  normalizeLocations,
  readLocationContext,
  resolveSymbolPosition,
} from "./format";
import { type DetectedServer, serverDisplayName } from "./servers";
import { type EngineState, type LspActionParams, parseClientKey } from "./state";
import { statusReport, updateStatusData } from "./status";

class ServerError extends Error {
  constructor(
    readonly server: DetectedServer,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

function isUnsupportedMethodError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /-32601|method not found|not supported|not implemented/i.test(msg);
}

/** Run one `lsp` tool action and return its text response. */
export async function runAction(state: EngineState, params: LspActionParams, cwd: string): Promise<string> {
  const { action, file, line, symbol, occurrence, new_name } = params;

  // ── Status ──
  if (action === "status") {
    return statusReport(state) ?? "No language servers or linters detected for this project.";
  }

  // ── Workspace symbol search (no file required — broadcasts to all clients) ──
  if (action === "workspace_symbol") {
    const workspaceQuery = params.query;
    if (!workspaceQuery) return "Error: query parameter required for workspace_symbol";

    const allResults: SymbolInformation[] = [];
    for (const [, c] of state.clients) {
      if (c.dead) continue;
      if (!c.capabilities.workspaceSymbolProvider) continue;
      try {
        const raw = (await c.request("workspace/symbol", {
          query: workspaceQuery,
        })) as SymbolInformation[] | null;
        if (raw && raw.length > 0) {
          // Translate each result's location URI server→host for that client.
          if (c.pathMap) {
            for (const s of raw) {
              if (s?.location) s.location = { ...s.location, uri: translateLocationUri(s.location.uri, c.pathMap) };
            }
          }
          allResults.push(...raw);
        }
      } catch {
        // Non-fatal: server may not support workspace symbols or timed out
      }
    }

    if (allResults.length === 0) return `No workspace symbols found for "${workspaceQuery}"`;

    allResults.sort((a, b) => a.name.localeCompare(b.name));
    const lines = allResults.map((s) => formatSymbolInformation(s, cwd));
    return `Workspace symbols matching "${workspaceQuery}" (${allResults.length}):\n${lines.join("\n")}`;
  }

  // ── Restart servers ──
  if (action === "restart") {
    if (file) {
      // Restart only the server for this file's project
      const abs = path.resolve(cwd, file);
      const pair = await getClientForFile(state, abs);
      if (!pair) return `No language server available for ${file}`;

      const { client } = pair;
      const serverName = client.name;

      // Find and remove the client key for this specific server+root
      let removedKey: string | undefined;
      for (const [key, c] of state.clients) {
        if (c === client) {
          removedKey = key;
          break;
        }
      }

      await client.shutdown();
      if (removedKey) state.clients.delete(removedKey);

      // Re-create the server
      const { root } = removedKey ? parseClientKey(removedKey) : { root: cwd };
      const newClient = await getClientAt(state, serverName, root);
      if (newClient) {
        updateStatusData(state);
        return `Restarted ${serverName} (root: ${root})`;
      }
      return `Failed to restart ${serverName}`;
    }

    return restartAllClients(state);
  }

  // ── File-based actions ──
  if (!file) {
    return "Error: file parameter required for this action";
  }

  const abs = path.resolve(cwd, file);
  if (!fs.existsSync(abs)) {
    return `Error: file not found: ${file}`;
  }

  const pairs = await getClientsForFile(state, abs);
  if (pairs.length === 0) {
    return `No language server available for ${file}`;
  }

  try {
    for (const { client } of pairs) await openFile(client, abs);

    let docSymbols: DocumentSymbol[] | undefined;
    if (symbol) {
      for (const { client } of pairs) {
        if (!client.capabilities.documentSymbolProvider) continue;
        try {
          const raw = (await client.request("textDocument/documentSymbol", {
            textDocument: { uri: serverUriFor(client, abs) },
          })) as (DocumentSymbol | SymbolInformation)[] | null;
          if (raw && raw.length > 0 && "selectionRange" in raw[0]) {
            docSymbols = raw as DocumentSymbol[];
            break;
          }
        } catch {
          // Non-fatal: try the next server / textual resolution
        }
      }
    }

    const resolved = resolveSymbolPosition(abs, line, symbol, occurrence, docSymbols);
    const position = { line: resolved.line, character: resolved.character };
    const displayLine = resolved.line + 1; // 1-based for display

    // Build diagnostic info about position resolution
    let posInfo: string;
    if (!symbol) {
      posInfo = ``;
    } else if (resolved.found) {
      const method = resolved.source === "semantic" ? "semantic" : "textual";
      const occInfo =
        resolved.occurrenceCount && resolved.occurrenceCount > 1
          ? ` (occurrence ${occurrence ?? 1} of ${resolved.occurrenceCount})`
          : "";
      // Hint when the resolved line differs from what the agent asked for.
      // The agent should know the fallback happened so it can calibrate trust.
      const fallbackHint = line !== undefined && displayLine !== line ? ` (resolved from nearby line ${line})` : "";
      posInfo = ` (symbol "${symbol}" at ${displayLine}:${resolved.character + 1} via ${method}${occInfo}${fallbackHint})`;
    } else if (line !== undefined) {
      // Symbol specified + line specified, but not found on that line
      const occInfo = resolved.occurrenceCount === 0 ? " — symbol not found on this line" : "";
      posInfo = ` (symbol "${symbol}" not found at line ${line}${occInfo})`;
    } else {
      // Symbol specified, no line, not found anywhere
      posInfo = ` (symbol "${symbol}" not found in file)`;
    }

    switch (action) {
      case "diagnostics": {
        const result = await getDiagnosticsForFile(state, file, cwd, { explicit: true });
        if (!result) return "No language server found for this file";
        if (result.messages.length === 0) return "No diagnostics";
        return `${result.summary}:\n${result.messages.join("\n")}`;
      }

      case "definition": {
        const locs = await collectLocations(pairs, abs, position, "textDocument/definition", "definitionProvider");
        if (locs.length === 0) {
          const ctx = readLocationContext(abs, displayLine, 2).join("\n");
          return `No definition found${posInfo}. Context around line ${displayLine}:\n${ctx}`;
        }
        const lines = locs.map((l) => formatLocationWithContext(l, cwd));
        return `Found ${locs.length} definition(s)${posInfo}:\n${lines.join("\n")}`;
      }

      case "type_definition": {
        const locs = await collectLocations(
          pairs,
          abs,
          position,
          "textDocument/typeDefinition",
          "typeDefinitionProvider",
        );
        if (locs.length === 0) {
          const ctx = readLocationContext(abs, displayLine, 2).join("\n");
          return `No type definition found${posInfo}. Context around line ${displayLine}:\n${ctx}`;
        }
        const lines = locs.map((l) => formatLocationWithContext(l, cwd));
        return `Found ${locs.length} type definition(s)${posInfo}:\n${lines.join("\n")}`;
      }

      case "implementation": {
        const locs = await collectLocations(
          pairs,
          abs,
          position,
          "textDocument/implementation",
          "implementationProvider",
        );
        if (locs.length === 0) {
          const ctx = readLocationContext(abs, displayLine, 2).join("\n");
          return `No implementation found${posInfo}. Context around line ${displayLine}:\n${ctx}`;
        }
        const lines = locs.map((l) => formatLocationWithContext(l, cwd));
        return `Found ${locs.length} implementation(s)${posInfo}:\n${lines.join("\n")}`;
      }

      case "references": {
        const locs = await collectLocations(pairs, abs, position, "textDocument/references", "referencesProvider", {
          context: { includeDeclaration: true },
        });
        if (locs.length === 0) {
          const ctx = readLocationContext(abs, displayLine, 2).join("\n");
          return `No references found${posInfo}. Context around line ${displayLine}:\n${ctx}`;
        }
        const contextLimit = 30;
        const withContext = locs.slice(0, contextLimit);
        const rest = locs.slice(contextLimit);
        const lines = withContext.map((l) => formatLocationWithContext(l, cwd));
        if (rest.length > 0) {
          lines.push(`  ... ${rest.length} additional reference(s)`);
          lines.push(...rest.map((l) => `  ${formatLocation(l, cwd)}`));
        }
        // Include posInfo when fallback resolved to a different line
        return `Found ${locs.length} reference(s)${posInfo}:\n${lines.join("\n")}`;
      }

      case "incoming":
      case "outgoing": {
        const MAX_HIERARCHY_RESULTS = 30;
        const nodes: Array<{ hostFile: string; line0: number; name: string }> = [];
        let firstError: unknown;
        let prepareAnswered = false;
        let callsAnswered = false;
        let sawItem = false;
        for (const { client, server } of pairs) {
          try {
            const items = await prepareCallHierarchy(client, serverUriFor(client, abs), position);
            prepareAnswered = true;
            if (items.length === 0) continue;
            sawItem = true;
            const item = items.find((i) => i.name === (symbol ?? items[0].name)) ?? items[0];
            const calls = action === "incoming" ? await incomingCalls(client, item) : await outgoingCalls(client, item);
            callsAnswered = true;
            const incoming = action === "incoming";
            const mapped = incoming
              ? (calls as CallHierarchyIncomingCall[]).map((c) => ({
                  item: c.from,
                  line0: (c.fromRanges[0] ?? c.from.selectionRange).start.line,
                }))
              : (calls as CallHierarchyOutgoingCall[]).map((c) => ({
                  item: c.to,
                  line0: c.to.selectionRange.start.line,
                }));
            for (const { item: sym, line0 } of mapped) {
              nodes.push({ hostFile: uriToFile(translateLocationUri(sym.uri, client.pathMap)), line0, name: sym.name });
            }
          } catch (err) {
            if (!isUnsupportedMethodError(err)) firstError ??= new ServerError(server, err);
          }
        }
        if (nodes.length === 0) {
          if ((sawItem && !callsAnswered) || (!sawItem && !prepareAnswered)) {
            if (firstError !== undefined) throw firstError;
          }
          if (!sawItem) {
            return `No callable definition found${posInfo}. Context around line ${displayLine}:\n${readLocationContext(abs, displayLine, 2).join("\n")}`;
          }
          return action === "incoming" ? `No callers found${posInfo}` : `No outgoing calls found${posInfo}`;
        }
        const seen = new Set<string>();
        const unique = nodes.filter(({ hostFile, line0, name }) => {
          const key = `${hostFile}:${line0}:${name}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        const lines = unique.slice(0, MAX_HIERARCHY_RESULTS).map(({ hostFile, line0, name }) => {
          return `  ${formatCallerLocation(hostFile, line0, cwd)} — ${name}`;
        });
        if (unique.length > MAX_HIERARCHY_RESULTS) {
          lines.push(`  ... ${unique.length - MAX_HIERARCHY_RESULTS} more`);
        }
        const verb = action === "incoming" ? "callers" : "calls";
        return `Found ${unique.length} ${verb}${posInfo}:\n${lines.join("\n")}`;
      }

      case "hover": {
        const blocks = await collectHovers(pairs, abs, position);
        if (blocks.length === 0) {
          const ctx = readLocationContext(abs, displayLine, 2).join("\n");
          return `No hover information${posInfo}. Context around line ${displayLine}:\n${ctx}`;
        }
        const hoverText =
          blocks.length === 1 ? blocks[0].text : blocks.map((b) => `[${b.server}]\n${b.text}`).join("\n\n");
        if (line !== undefined && displayLine !== line) {
          return `${posInfo}\n${hoverText}`;
        }
        return hoverText;
      }

      case "symbols": {
        const symbolClients = pairs.filter(({ client }) => client.capabilities.documentSymbolProvider);
        let timeoutMessage: string | null = null;
        let answered = false;
        let firstError: unknown;
        for (const { client, server: symbolServer } of symbolClients) {
          try {
            const raw = (await client.request("textDocument/documentSymbol", {
              textDocument: { uri: serverUriFor(client, abs) },
            })) as (DocumentSymbol | SymbolInformation)[] | null;
            answered = true;
            if (!raw || raw.length === 0) continue;
            state.coldServers.delete(symbolServer.name);
            const relPath = path.relative(cwd, abs);
            if ("selectionRange" in raw[0]) {
              const lines = (raw as DocumentSymbol[]).flatMap((s) => formatDocumentSymbol(s));
              return `Symbols in ${relPath}:\n${lines.join("\n")}`;
            }
            const lines = (raw as SymbolInformation[]).map((s) => formatSymbolInformation(s, cwd));
            return `Symbols in ${relPath}:\n${lines.join("\n")}`;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("timed out")) {
              state.coldServers.set(symbolServer.name, Date.now());
              timeoutMessage = `${serverDisplayName(symbolServer.name)} is still indexing ${path.relative(cwd, abs)} (timed out after ${
                LSP_REQUEST_TIMEOUT_MS / 1000
              }s). The file analysis continues in the background — try again immediately, or use read with offset/limit in the meantime.`;
              continue;
            }
            firstError ??= new ServerError(symbolServer, err);
          }
        }
        if (timeoutMessage) return timeoutMessage;
        if (!answered && firstError !== undefined) throw firstError;
        return "No symbols found";
      }

      case "rename": {
        if (!new_name) return "Error: new_name parameter required for rename";

        const renameClients = pairs.filter(({ client }) => client.capabilities.renameProvider);
        let chosen: { client: LspClient; raw: WorkspaceEdit } | null = null;
        let answered = false;
        let firstError: unknown;
        for (const { client, server } of renameClients) {
          try {
            const raw = (await client.request("textDocument/rename", {
              textDocument: { uri: serverUriFor(client, abs) },
              position,
              newName: new_name,
            })) as WorkspaceEdit | null;
            answered = true;
            if (raw && ((raw.changes && Object.keys(raw.changes).length > 0) || raw.documentChanges?.length)) {
              chosen = { client, raw };
              break;
            }
          } catch (err) {
            firstError ??= new ServerError(server, err);
          }
        }

        if (!chosen) {
          if (!answered && firstError !== undefined) throw firstError;
          const context = readLocationContext(abs, displayLine, 3).join("\n");
          // If the symbol resolved (semantically or textually) but the
          // server returned no edits, the most common cause is a server
          // that hasn't finished indexing this file for the rename/
          // references provider yet — the read-only providers (hover,
          // references, documentSymbol) often warm up before rename does.
          // The reliable fix is to run `references` first (it confirms the
          // symbol AND warms the index), then retry rename.
          const warmHint = resolved.found
            ? "\n\nThe symbol resolved at this position, so the server may still be indexing for the rename provider. This is often transient — retry, or run `references` first (it warms the index and confirms the symbol)."
            : "";
          return `Rename failed — no renameable symbol found at line ${displayLine}${
            symbol ? `, symbol "${symbol}"` : ""
          }.${warmHint}\n\nContext around line ${displayLine}:\n${context}\n\nCheck: is the line number correct? Use the \`symbol\` parameter to target a specific identifier.`;
        }

        // Apply the edits. rust-analyzer returns `documentChanges`;
        // tsserver/others may return `changes`. applyWorkspaceEdit handles
        // both (documentChanges is authoritative when present) and syncs
        // each file back to the server so subsequent renames use fresh
        // positions instead of corrupting the file.
        const { applied, unsupported } = await applyWorkspaceEdit(
          translateWorkspaceEdit(chosen.raw, chosen.client.pathMap),
          cwd,
          async (editPath) => {
            for (const { client } of pairs) await syncFile(client, editPath);
          },
        );

        const lines = applied.map((r) => `  ${r.path}: ${r.count} edit(s)`);
        if (unsupported.length > 0) {
          lines.push(`  (skipped unsupported resource ops: ${unsupported.join(", ")})`);
        }
        return `Renamed to "${new_name}":\n${lines.join("\n")}`;
      }

      case "codeAction": {
        const owned = await collectCodeActions(pairs, abs, {
          start: { line: resolved.line, character: resolved.character },
          end: { line: resolved.line, character: resolved.character },
        });

        if (owned.length === 0) return "No code actions available at this position";

        const context = readLocationContext(abs, displayLine, 5).join("\n");
        const multi = new Set(owned.map((entry) => entry.server.name)).size > 1;

        const lines: string[] = [`Available code actions (${owned.length}):`];
        for (let i = 0; i < owned.length; i++) {
          const a = owned[i].action;
          const preferred = a.isPreferred ? " [preferred]" : "";
          const disabled = a.disabled ? ` (disabled: ${a.disabled.reason})` : "";
          const kind = a.kind ? ` [${a.kind}]` : "";
          const serverTag = multi ? ` (${serverDisplayName(owned[i].server.name)})` : "";
          lines.push(`  [${i}]${kind} ${a.title}${preferred}${disabled}${serverTag}`);
        }
        lines.push("");
        lines.push(`Context around line ${displayLine}:`);
        lines.push(context);
        lines.push("");
        lines.push(
          "To apply: use action 'codeActionApply' with the index of the action (or `name` for a substring of the title).",
        );
        return lines.join("\n");
      }

      case "codeActionApply": {
        const idx = params.index;
        const name = params.name;
        if ((idx === undefined || idx < 0) && !name) {
          return "Error: index or name parameter required. Use 'codeAction' first to see available actions.";
        }

        const owned = await collectCodeActions(pairs, abs, {
          start: { line: resolved.line, character: resolved.character },
          end: { line: resolved.line, character: resolved.character },
        });

        if (owned.length === 0) return "No code actions available at this position";

        let selectedEntry: { client: LspClient; server: DetectedServer; action: CodeAction };
        if (name) {
          const q = name.toLowerCase();
          const found = owned.find((entry) => entry.action.title.toLowerCase().includes(q));
          if (!found) {
            return `No code action matching "${name}". Available: ${owned.map((entry) => `"${entry.action.title}"`).join(", ")}`;
          }
          selectedEntry = found;
        } else {
          if (idx === undefined || idx >= owned.length) {
            return `Invalid index ${idx}. Available actions: 0-${owned.length - 1}`;
          }
          selectedEntry = owned[idx];
        }
        const { client: actionClient, action: selected } = selectedEntry;

        if (selected.disabled) {
          return `Code action "${selected.title}" is disabled: ${selected.disabled.reason}`;
        }

        let resolvedAction: CodeAction = selected;
        if (!selected.edit && selected.data) {
          try {
            resolvedAction = (await actionClient.request("codeAction/resolve", {
              ...selected,
            })) as CodeAction;
          } catch {
            // Some servers don't support resolve — try applying directly
          }
        }

        const apply = async (edit: WorkspaceEdit): Promise<string> => {
          let result: Awaited<ReturnType<typeof applyWorkspaceEdit>>;
          try {
            result = await applyWorkspaceEdit(
              translateWorkspaceEdit(edit, actionClient.pathMap),
              cwd,
              async (editPath) => {
                for (const { client } of pairs) await syncFile(client, editPath);
              },
            );
          } catch (err) {
            throw new ServerError(selectedEntry.server, err);
          }
          const { applied, unsupported } = result;
          const appliedLines = applied.map((r) => `  ${r.path}: ${r.count} edit(s)`);
          if (unsupported.length > 0) {
            appliedLines.push(`  (skipped unsupported resource ops: ${unsupported.join(", ")})`);
          }
          return appliedLines.join("\n");
        };

        if (resolvedAction.edit) {
          return `Applied "${selected.title}":\n${await apply(resolvedAction.edit)}`;
        }

        if (resolvedAction.command) {
          state.lastServerAppliedPaths = null;
          let result: WorkspaceEdit | null;
          try {
            result = (await actionClient.request("workspace/executeCommand", {
              command: resolvedAction.command.command,
              arguments: resolvedAction.command.arguments ?? [],
            })) as WorkspaceEdit | null;
          } catch (err) {
            throw new ServerError(selectedEntry.server, err);
          }
          const serverApplied = state.lastServerAppliedPaths as string[] | null;
          if (serverApplied && serverApplied.length > 0) {
            return `Executed "${selected.title}" (${resolvedAction.command.command}):\n${serverApplied
              .map((p) => `  ${p}`)
              .join("\n")}`;
          }
          if (
            result &&
            ((result.changes && Object.keys(result.changes).length > 0) || result.documentChanges?.length)
          ) {
            return `Executed "${selected.title}" (${resolvedAction.command.command}):\n${await apply(result)}`;
          }
          return `Command "${resolvedAction.command.command}" executed but returned no edits. It may require editor-side confirmation or act outside the workspace.`;
        }

        return `Code action "${selected.title}" has no edit and no executable command.`;
      }

      default:
        return `Unknown action: ${action}`;
    }
  } catch (err) {
    const server = err instanceof ServerError ? err.server : pairs[0].server;
    // The client prepends "LSP error: " to JSON-RPC error rejections; strip
    // it here so we don't get the doubled "LSP error (server): LSP error: …".
    const raw = err instanceof Error ? err.message : String(err);
    const msg = raw.replace(/^LSP error:\s*/, "");
    // Some server errors right after opening a file are transient: the
    // server hasn't finished indexing the rename/references provider even
    // though it parsed the file for read-only queries. JSON-RPC codes:
    //   -32602 InvalidParams (rust-analyzer: "No references found at position")
    //   -32801 ContentModified (the document changed under the server)
    // Neither means the call is permanently wrong. Tell the agent it's
    // likely transient and how to warm the index, rather than letting it
    // bail to a manual fallback on the first failure.
    const transientHint = /\(-32602\)|\(-32801\)/.test(msg)
      ? " This is often transient (the server may still be indexing after opening the file) — retry, or run `references` first to warm the index and confirm the symbol resolves."
      : "";
    return `LSP error (${serverDisplayName(server.name)}): ${msg}${transientHint}`;
  }
}

/**
 * Request code actions at a range. `context.diagnostics` carries the file's
 * known diagnostics on the queried range — required in practice: the TS7
 * native server returns NOTHING without them (verified live; VS Code passes
 * them too), and an empty unfiltered response is additionally retried with
 * the standard kinds since tsgo returns none without `only`.
 */
async function requestCodeActions(
  client: Pick<LspClient, "diagnostics" | "request">,
  uri: string,
  hostFile: string,
  range: { start: { line: number; character: number }; end: { line: number; character: number } },
): Promise<CodeAction[]> {
  const known = client.diagnostics.get(fileToUri(hostFile)) ?? [];
  const inRange = known.filter((d) => d.range.start.line <= range.end.line && d.range.end.line >= range.start.line);
  const query = async (only?: string[]) =>
    (await client.request("textDocument/codeAction", {
      textDocument: { uri },
      range,
      context: { diagnostics: inRange, ...(only ? { only } : {}) },
    })) as CodeAction[];
  const raw = await query();
  if (raw && raw.length > 0) return raw;
  return query(["quickfix", "refactor", "source"]);
}

export interface QueryClient {
  capabilities: LspClient["capabilities"];
  pathMap: LspClient["pathMap"];
  request: LspClient["request"];
  diagnostics: LspClient["diagnostics"];
}

export type ClientPair<C extends QueryClient = QueryClient> = {
  client: C;
  server: DetectedServer;
};

export type LocationCapability =
  | "definitionProvider"
  | "typeDefinitionProvider"
  | "implementationProvider"
  | "referencesProvider";

function dedupeLocations(locations: Location[]): Location[] {
  const seen = new Set<string>();
  return locations.filter((loc) => {
    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}:${loc.range.end.line}:${loc.range.end.character}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function collectLocations<C extends QueryClient>(
  pairs: Array<ClientPair<C>>,
  abs: string,
  position: Position,
  method:
    | "textDocument/definition"
    | "textDocument/typeDefinition"
    | "textDocument/implementation"
    | "textDocument/references",
  capability: LocationCapability,
  extra: Record<string, unknown> = {},
): Promise<Location[]> {
  const locations: Location[] = [];
  let answered = false;
  let firstError: unknown;
  for (const { client, server } of pairs) {
    if (!client.capabilities[capability]) continue;
    try {
      const raw = await client.request(method, {
        textDocument: { uri: serverUriFor(client, abs) },
        position,
        ...extra,
      });
      answered = true;
      locations.push(...normalizeLocations(raw, client.pathMap));
    } catch (err) {
      firstError ??= new ServerError(server, err);
    }
  }
  if (!answered && firstError !== undefined) throw firstError;
  return dedupeLocations(locations);
}

export async function collectHovers<C extends QueryClient>(
  pairs: Array<ClientPair<C>>,
  abs: string,
  position: Position,
): Promise<Array<{ server: string; text: string }>> {
  const hoverClients = pairs.filter(({ client }) => client.capabilities.hoverProvider);
  const blocks: Array<{ server: string; text: string }> = [];
  let answered = false;
  let firstError: unknown;
  for (const { client, server } of hoverClients) {
    try {
      const raw = (await client.request("textDocument/hover", {
        textDocument: { uri: serverUriFor(client, abs) },
        position,
      })) as Hover | null;
      answered = true;
      if (raw?.contents) {
        const text = extractHoverText(raw.contents);
        if (text) blocks.push({ server: serverDisplayName(server.name), text });
      }
    } catch (err) {
      firstError ??= new ServerError(server, err);
    }
  }
  if (!answered && firstError !== undefined) throw firstError;
  return blocks;
}

export interface OwnedCodeAction<C extends QueryClient = QueryClient> {
  client: C;
  server: DetectedServer;
  action: CodeAction;
}

export async function collectCodeActions<C extends QueryClient>(
  pairs: Array<ClientPair<C>>,
  abs: string,
  range: { start: Position; end: Position },
): Promise<Array<OwnedCodeAction<C>>> {
  const owned: Array<OwnedCodeAction<C>> = [];
  let answered = false;
  let firstError: unknown;
  for (const { client, server } of pairs) {
    if (!client.capabilities.codeActionProvider) continue;
    try {
      const actions = await requestCodeActions(client, serverUriFor(client, abs), abs, range);
      answered = true;
      for (const action of actions) owned.push({ client, server, action });
    } catch (err) {
      firstError ??= new ServerError(server, err);
    }
  }
  if (!answered && firstError !== undefined) throw firstError;
  return owned;
}
