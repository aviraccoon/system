/**
 * `/router` is one surface over the LLM routers this repo uses.
 *
 * Registration is per router, the command is not: a source module owns how its
 * router is reached and what a route means, and they share this command so the
 * list, the keys and the failure messages stay one thing.
 *
 * Rows are ranked by cost at this machine's own token mix and by measured
 * throughput, so the order answers "what should I pin" rather than "what is
 * cheapest on one axis". Enter applies the highlighted row to the session; the
 * source is a column, not an argument.
 */

import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth } from "@earendil-works/pi-tui";
import { dialogKey, indexAfterKey, indexAfterWheel } from "../shared/dialog-keys";
import type { Route } from "../shared/route-catalog";
import { loadSessionWorkload, workloadShares } from "../shared/session-workload";
import { shortcutLabel } from "../shared/shortcuts";
import { collectRoutes } from "./command";
import { buildRows, DEFAULT_VIEW, scopeOptions, type View, type ViewRow, viewAfterKey, viewTitle } from "./dialog";
import { ROUTER_SHORTCUTS } from "./shortcuts";
import { sources } from "./sources";
import { pickAtStartup } from "./startup";
import { applyToggle, loadState, type RouterState, saveState, statePath } from "./state";

/** Toggles survive the dialog for the rest of the process, not across launches. */
let sessionView: View = DEFAULT_VIEW;

/** The stored preference, loaded on first use. View toggles last for the process;
 * this one is remembered. */
const STATE_FILE = statePath(homedir());
let preferences: RouterState | undefined;
const readPreferences = (): RouterState => (preferences ??= loadState(STATE_FILE));

const WINDOW_ROWS = 12;

/** Long enough for a slow catalogue, short enough that a dead network does not
 * hold the first prompt. A timeout falls back to whatever the cache holds. */
const STARTUP_TIMEOUT_MS = 8_000;

export default function router(pi: ExtensionAPI): void {
  // Queued during load and applied once the runner has its context, so this is
  // safe before the first event. Models are fetched when the registry asks, not
  // here, so loading the extension reaches no network.
  for (const source of sources) {
    if (!source.provider) continue;
    const provider = source.provider;
    pi.registerProvider(source.id, {
      name: provider.name,
      baseUrl: provider.baseUrl,
      api: provider.api,
      refreshModels: provider.models,
    });
  }

  // A fresh session starts on the best route for the checkpoint it already
  // chose, so the model choice is respected and only the host changes. Fresh
  // data wins over a fast start, bounded by the fetch timeout; when that yields
  // nothing the catalogue is whatever the cache holds, and when nothing is
  // cached the configured model stays.
  pi.on("session_start", async (event, ctx) => {
    const current = ctx.model;
    if (!current) return;
    try {
      await pickAtStartup({
        reason: event.reason,
        mode: ctx.mode,
        autoPick: () => readPreferences().autoPick,
        current: { id: current.id, provider: current.provider },
        fetchRoutes: async () =>
          (await collectRoutes(sources, { fresh: true, signal: AbortSignal.timeout(STARTUP_TIMEOUT_MS) })).routes,
        cachedRoutes: () => sources.flatMap((source) => source.cached?.() ?? []),
        apply: async (route) => {
          const model = ctx.modelRegistry.getModelOfType("chat", route.source, route.id);
          return model ? await pi.setModel(model) : false;
        },
        notify: (message, level) => ctx.ui.notify(message, level),
        status: (text) => ctx.ui.setStatus("router", text),
        shares: () => workloadShares(loadSessionWorkload()),
      });
    } catch (error) {
      ctx.ui.setStatus("router", undefined);
      ctx.ui.notify(
        `router: could not pick a route: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }
  });

  function print(ctx: ExtensionCommandContext, text: string): void {
    // RPC has a notification channel; print and json modes have a no-op
    // `ui.notify`, so they get stderr and json's stdout clean.
    if (ctx.mode === "rpc" || ctx.mode === "tui") ctx.ui.notify(text);
    else process.stderr.write(`${text}\n`);
  }

  async function pick(ctx: ExtensionCommandContext, initial: Route[]): Promise<void> {
    const shares = workloadShares(loadSessionWorkload());
    const hints = () =>
      `↑↓ move  enter apply  type to search  ${shortcutLabel(ROUTER_SHORTCUTS.sort)} sort  ${shortcutLabel(ROUTER_SHORTCUTS.scope)} scope  ${shortcutLabel(ROUTER_SHORTCUTS.tiers)} tiers  ${shortcutLabel(ROUTER_SHORTCUTS.refresh)} refresh  ${shortcutLabel(ROUTER_SHORTCUTS.auto)} auto ${readPreferences().autoPick ? "on" : "off"}  esc clear/close`;

    const chosen = await ctx.ui.custom<ViewRow | undefined>((tui, theme, _keybindings, done) => {
      let routes = initial;
      let rows = buildRows(routes, sessionView, sources, shares);
      let index = 0;
      let top = 0;
      let refreshing = false;

      const title = (): string => {
        const text = viewTitle(sessionView, sources, rows.length);
        return refreshing ? `${text} · refreshing` : text;
      };

      const clamp = (): void => {
        top = Math.max(0, Math.min(top, Math.max(0, rows.length - WINDOW_ROWS)));
        if (index < top) top = index;
        if (index >= top + WINDOW_ROWS) top = index - WINDOW_ROWS + 1;
      };

      const rebuild = (): void => {
        rows = buildRows(routes, sessionView, sources, shares);
        index = Math.min(index, Math.max(0, rows.length - 1));
        clamp();
      };

      // A refresh keeps the list on screen: the rows are replaced only when the
      // fetch produced some, so a router that is down leaves the old prices
      // visible and reports itself in a notice instead.
      const refresh = (): void => {
        if (refreshing) return;
        refreshing = true;
        tui.requestRender();
        void collectRoutes(sources, { fresh: true, signal: ctx.signal }).then(({ routes: fetched, failures }) => {
          refreshing = false;
          if (fetched.length > 0) routes = fetched;
          rebuild();
          tui.requestRender();
          for (const failure of failures) ctx.ui.notify(`router: ${failure}`, "warning");
        });
      };

      return {
        render(width: number): string[] {
          const lines: string[] = [];
          lines.push(theme.fg("dim", "─".repeat(width)));
          lines.push(truncateToWidth(theme.fg("accent", theme.bold(title())), width));
          for (let i = top; i < Math.min(rows.length, top + WINDOW_ROWS); i++) {
            const row = rows[i];
            const marker = i === index ? ">" : " ";
            const text = `${marker} ${row.label}`;
            lines.push(truncateToWidth(i === index ? theme.fg("accent", text) : text, width));
          }
          if (rows.length > WINDOW_ROWS) {
            lines.push(theme.fg("dim", `  ${top + 1}-${Math.min(rows.length, top + WINDOW_ROWS)} of ${rows.length}`));
          }
          lines.push(truncateToWidth(theme.fg("dim", hints()), width));
          lines.push(theme.fg("dim", "─".repeat(width)));
          return lines;
        },
        invalidate(): void {},
        handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
          if (event.type !== "wheel" || !event.wheelDelta) return undefined;
          const next = indexAfterWheel(index, rows.length, event.wheelDelta);
          const moved = next !== index;
          index = next;
          if (moved) clamp();
          return { handled: true, render: moved };
        },
        handleInput(data: string): void {
          const key = dialogKey(data, Object.values(ROUTER_SHORTCUTS));
          // A filter is the first thing Esc should clear; closing is second.
          if (key.kind === "escape" && sessionView.filter === "") {
            done(undefined);
            return;
          }
          if (key.kind === "enter") {
            done(rows[index]);
            return;
          }
          if (key.kind === "chord" && key.id === ROUTER_SHORTCUTS.refresh) {
            refresh();
            return;
          }
          if (key.kind === "chord" && key.id === ROUTER_SHORTCUTS.auto) {
            const applied = applyToggle(readPreferences(), (next) => saveState(STATE_FILE, next));
            preferences = applied.state;
            if (applied.notice !== undefined) ctx.ui.notify(applied.notice, "warning");
            tui.requestRender();
            return;
          }
          if (key.kind === "none") return;
          if (key.kind === "move") {
            index = indexAfterKey(index, rows.length, WINDOW_ROWS, key);
          } else {
            sessionView = viewAfterKey(sessionView, key, scopeOptions(sources).length);
            rebuild();
          }
          clamp();
          tui.requestRender();
        },
      };
    });

    if (!chosen) return;
    const { route } = chosen;
    const model = ctx.modelRegistry.getModelOfType("chat", route.source, route.id);
    if (!model) {
      ctx.ui.notify(`router: ${route.id} is not a registered model yet; /reload once the catalogue loads`, "warning");
      return;
    }
    const applied = await pi.setModel(model);
    ctx.ui.notify(
      applied ? `router: ${route.id}` : `router: could not switch to ${route.id}`,
      applied ? "info" : "warning",
    );
  }

  pi.registerCommand("router", {
    description: "Pick a route from the configured LLM routers",
    handler: async (_args, ctx) => {
      const { routes, failures } = await collectRoutes(sources, { signal: ctx.signal });

      if (routes.length === 0) {
        const detail = failures.length > 0 ? ` (${failures.join("; ")})` : "";
        ctx.ui.notify(`router: no routes${detail}`, "warning");
        return;
      }
      for (const failure of failures) ctx.ui.notify(`router: ${failure}`, "warning");

      // No picker outside the TUI: RPC's `custom` resolves with "not supported",
      // and print/json mode has no terminal. Both get the current view instead.
      if (ctx.mode !== "tui") {
        const rows = buildRows(routes, sessionView, sources, workloadShares(loadSessionWorkload()));
        print(ctx, rows.map((row) => row.label).join("\n"));
        return;
      }
      await pick(ctx, routes);
    },
  });
}
