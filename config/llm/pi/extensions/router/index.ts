/**
 * `/router` is one surface over the LLM routers this repo uses.
 *
 * Registration is per router, the command is not: a source module owns how its
 * router is reached and what a route means, and they share this command so the
 * list, the keys and the failure messages stay one thing.
 *
 * Rows are ranked by cost at this machine's own token mix and by measured
 * throughput, so the order answers "what should I pin" rather than "what is
 * cheapest on one axis". Enter applies the highlighted route to the session; an
 * endpoint-pinned route also records a session pin in the request payload,
 * remembered in the session and restored on reload and resume. The source is a
 * column, not an argument.
 */

import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth } from "@earendil-works/pi-tui";
import { dialogKey, indexAfterKey, indexAfterWheel } from "../shared/dialog-keys";
import type { OrCatalogLog } from "../shared/or-catalog";
import { type Route, routeReference } from "../shared/route-catalog";
import {
  parseRoutePinEnv,
  pinEntryData,
  ROUTER_PIN_ENTRY_TYPE,
  ROUTER_PIN_ENV,
  type RoutePin,
  restorePinState,
} from "../shared/route-pin";
import { routeProviderFor } from "../shared/route-select";
import { applyToggle, loadState, type RouterState, saveState, statePath } from "../shared/router-state";
import { loadSessionWorkload, workloadShares } from "../shared/session-workload";
import { shortcutLabel } from "../shared/shortcuts";
import { type CollectOptions, collectRoutes } from "./command";
import {
  buildRows,
  DEFAULT_VIEW,
  type PickerItem,
  pickerState,
  scopeOptions,
  type View,
  viewAfterKey,
  viewTitle,
} from "./dialog";
import { ROUTER_SHORTCUTS } from "./shortcuts";
import { sources } from "./sources";
import {
  activePin,
  applyPin,
  dataPolicyRefusalNotice,
  isDataPolicyRefusal,
  pinVerdict,
  zdrAsserted,
} from "./sources/openrouter";
import { pickAtStartup } from "./startup";

/** Toggles survive the dialog for the rest of the process, not across launches. */
let sessionView: View = DEFAULT_VIEW;

/** The stored preference, loaded on first use. View toggles last for the process;
 * this one is remembered. */
const STATE_FILE = statePath(homedir());
let preferences: RouterState | undefined;
const readPreferences = (): RouterState => (preferences ??= loadState(STATE_FILE));

const WINDOW_ROWS = 12;
const PIN_STATUS_KEY = "router-pin";

/** Long enough for a slow catalogue, short enough that a dead network does not
 * hold the first prompt. A timeout falls back to whatever the cache holds. */
const STARTUP_TIMEOUT_MS = 8_000;

export default function router(pi: ExtensionAPI): void {
  let pin: RoutePin | undefined;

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

  function setPinStatus(ctx: ExtensionContext): void {
    const active = activePin(pin, ctx.model);
    ctx.ui.setStatus(PIN_STATUS_KEY, active ? ctx.ui.theme.fg("warning", `pin ${active.endpoint}`) : undefined);
  }

  function writePin(ctx: ExtensionContext, next: RoutePin | undefined): void {
    pin = next;
    pi.appendEntry(ROUTER_PIN_ENTRY_TYPE, pinEntryData(next));
    setPinStatus(ctx);
  }

  function clearPin(ctx: ExtensionContext): void {
    writePin(ctx, undefined);
    ctx.ui.notify("router: pin cleared");
  }

  function queryOptions(ctx: ExtensionContext, fresh = false, log?: OrCatalogLog): CollectOptions {
    return {
      fresh,
      signal: ctx.signal,
      current: ctx.model ? { id: ctx.model.id, provider: ctx.model.provider, baseUrl: ctx.model.baseUrl } : undefined,
      apiKey: async (provider: string) => {
        try {
          return await ctx.modelRegistry.getApiKeyForProvider(provider);
        } catch {
          return undefined;
        }
      },
      log,
    };
  }

  async function collectWithWarnings(ctx: ExtensionContext, options: { fresh?: boolean; signal?: AbortSignal } = {}) {
    const warnings: string[] = [];
    const result = await collectRoutes(sources, {
      ...queryOptions(ctx, options.fresh ?? false),
      signal: options.signal ?? ctx.signal,
      log: { info: () => {}, warn: (message) => warnings.push(message) },
    });
    return { ...result, warnings };
  }

  function notifyWarning(ctx: ExtensionContext, text: string): void {
    if (ctx.mode === "tui" || ctx.mode === "rpc") ctx.ui.notify(`router: ${text}`, "warning");
    else process.stderr.write(`router: ${text}\n`);
  }

  function notifyWarnings(ctx: ExtensionContext, warnings: readonly string[]): void {
    for (const warning of warnings) {
      notifyWarning(ctx, warning.replace(/^Warning: /, ""));
    }
  }

  function resolveRouteModel(route: Route, ctx: ExtensionContext) {
    const provider = routeProviderFor(
      route,
      ctx.model ?? undefined,
      (candidate, id) => Boolean(ctx.modelRegistry.getModelOfType("chat", candidate, id)),
      sources,
    );
    return ctx.modelRegistry.getModelOfType("chat", provider, route.id);
  }

  async function applyRoute(route: Route, ctx: ExtensionContext): Promise<boolean> {
    const model = resolveRouteModel(route, ctx);
    if (!model) {
      throw new Error(`${routeReference(route)} is not a registered model yet; /reload once the catalogue loads`);
    }
    if (route.pin !== undefined) {
      const verdict = pinVerdict(
        {
          model: route.id,
          endpoint: route.pin,
          label: routeReference(route),
          zdrEligible: route.zdrEligible,
          safetyRetention: route.safetyRetention,
        },
        zdrAsserted(model),
      );
      if (!verdict.ok) throw new Error(verdict.reason);
      const sameModel = ctx.model?.provider === model.provider && ctx.model?.id === model.id;
      if (!sameModel && !(await pi.setModel(model))) return false;
      writePin(ctx, { model: route.id, endpoint: route.pin });
      if (verdict.warning) ctx.ui.notify(`router: ${verdict.warning}`, "warning");
      return true;
    }
    return await pi.setModel(model);
  }

  pi.on("before_provider_request", (event, ctx) => {
    const active = activePin(pin, ctx.model);
    if (!active) return;
    return applyPin(event.payload, active);
  });

  pi.on("model_select", (_event, ctx) => {
    setPinStatus(ctx);
  });

  // A data-policy rejection arrives as an error assistant message: pi-ai throws
  // on a non-2xx before `after_provider_response` is emitted, so that event
  // cannot see it. The source module recognizes the rejection a pin can cause.
  pi.on("message_end", (event, ctx) => {
    const active = activePin(pin, ctx.model);
    if (!active || !isDataPolicyRefusal(event.message)) return;
    notifyWarning(ctx, dataPolicyRefusalNotice(active));
  });

  // A fresh session starts on the best route for the checkpoint it already
  // chose, so the model choice is respected and only the host changes. Fresh
  // data wins over a fast start, bounded by the fetch timeout; when that yields
  // nothing the catalogue is whatever the cache holds, and when nothing is
  // cached the configured model stays.
  pi.on("session_start", async (event, ctx) => {
    const branchPin = restorePinState(ctx.sessionManager.getBranch());
    pin = branchPin.found ? branchPin.pin : parseRoutePinEnv(process.env[ROUTER_PIN_ENV]);
    setPinStatus(ctx);
    const current = ctx.model;
    if (!current) return;
    try {
      await pickAtStartup({
        reason: event.reason,
        mode: ctx.mode,
        autoPick: () => readPreferences().autoPick,
        current: {
          id: current.id,
          provider: current.provider,
          pin: pin && pin.model === current.id ? pin.endpoint : undefined,
        },
        fetchRoutes: async () => {
          const { routes, warnings } = await collectWithWarnings(ctx, {
            fresh: true,
            signal: AbortSignal.timeout(STARTUP_TIMEOUT_MS),
          });
          notifyWarnings(ctx, warnings);
          return routes;
        },
        cachedRoutes: () =>
          sources.flatMap(
            (source) => source.cached?.({ id: current.id, provider: current.provider, baseUrl: current.baseUrl }) ?? [],
          ),
        sameModel: (route) => {
          const model = resolveRouteModel(route, ctx);
          return model !== undefined && model.provider === current.provider && model.id === current.id;
        },
        apply: async (route) => applyRoute(route, ctx),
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

    const chosen = await ctx.ui.custom<PickerItem | undefined>((tui, theme, _keybindings, done) => {
      let routes = initial;
      let rows = buildRows(routes, sessionView, sources, shares);
      const start = pickerState(rows, pin !== undefined);
      let items = start.items;
      let index = start.index;
      let top = 0;
      let refreshing = false;

      const title = (): string => {
        const text = viewTitle(sessionView, sources, rows.length, shares);
        return refreshing ? `${text} · refreshing` : text;
      };

      const clamp = (): void => {
        top = Math.max(0, Math.min(top, Math.max(0, items.length - WINDOW_ROWS)));
        if (index < top) top = index;
        if (index >= top + WINDOW_ROWS) top = index - WINDOW_ROWS + 1;
      };

      const rebuild = (): void => {
        rows = buildRows(routes, sessionView, sources, shares);
        const next = pickerState(rows, pin !== undefined, index);
        items = next.items;
        index = next.index;
        clamp();
      };

      // A refresh keeps the list on screen: the rows are replaced only when the
      // fetch produced some, so a router that is down leaves the old prices
      // visible and reports itself in a notice instead.
      const refresh = (): void => {
        if (refreshing) return;
        refreshing = true;
        tui.requestRender();
        void collectWithWarnings(ctx, { fresh: true, signal: ctx.signal }).then(
          ({ routes: fetched, failures, warnings }) => {
            refreshing = false;
            if (fetched.length > 0) routes = fetched;
            rebuild();
            tui.requestRender();
            notifyWarnings(ctx, warnings);
            for (const failure of failures) notifyWarning(ctx, failure);
          },
        );
      };

      return {
        render(width: number): string[] {
          const lines: string[] = [];
          lines.push(theme.fg("dim", "─".repeat(width)));
          lines.push(truncateToWidth(theme.fg("accent", theme.bold(title())), width));
          for (let i = top; i < Math.min(items.length, top + WINDOW_ROWS); i++) {
            const item = items[i];
            const marker = i === index ? ">" : " ";
            const text = `${marker} ${item.label}`;
            lines.push(truncateToWidth(i === index ? theme.fg("accent", text) : text, width));
          }
          if (items.length > WINDOW_ROWS) {
            lines.push(theme.fg("dim", `  ${top + 1}-${Math.min(items.length, top + WINDOW_ROWS)} of ${items.length}`));
          }
          lines.push(truncateToWidth(theme.fg("dim", hints()), width));
          lines.push(theme.fg("dim", "─".repeat(width)));
          return lines;
        },
        invalidate(): void {},
        handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
          if (event.type !== "wheel" || !event.wheelDelta) return undefined;
          const next = indexAfterWheel(index, items.length, event.wheelDelta);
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
            done(items[index]);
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
            index = indexAfterKey(index, items.length, WINDOW_ROWS, key);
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
    if (chosen.action === "clear-pin") {
      clearPin(ctx);
      return;
    }
    const route = chosen.route;
    if (!route) return;
    try {
      const applied = await applyRoute(route, ctx);
      ctx.ui.notify(
        applied ? `router: ${routeReference(route)}` : `router: could not switch to ${routeReference(route)}`,
        applied ? "info" : "warning",
      );
    } catch (error) {
      ctx.ui.notify(`router: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  }

  pi.registerCommand("router", {
    description: "Pick a route or pin an endpoint for the session",
    handler: async (_args, ctx) => {
      const { routes, failures, warnings } = await collectWithWarnings(ctx);
      notifyWarnings(ctx, warnings);

      if (routes.length === 0 && pin === undefined) {
        const detail = failures.length > 0 ? ` (${failures.join("; ")})` : "";
        notifyWarning(ctx, `no routes${detail}`);
        return;
      }
      for (const failure of failures) notifyWarning(ctx, failure);

      // No picker outside the TUI: RPC's `custom` resolves with "not supported",
      // and print/json mode has no terminal. Both get the current view instead.
      if (ctx.mode !== "tui") {
        const rows = buildRows(routes, sessionView, sources, workloadShares(loadSessionWorkload()));
        const lines = rows.map((row) => row.label);
        if (pin) {
          lines.push(`router: pin ${pin.endpoint} stored; clear it from the picker in /router`);
        }
        print(ctx, lines.join("\n"));
        return;
      }
      await pick(ctx, routes);
    },
  });
}
