/**
 * Which route a fresh session starts on: the best one serving the checkpoint the
 * session already chose, ranked the way the picker ranks by default.
 *
 * The pick is per checkpoint, so an explicit model choice is respected and only
 * the host changes. Resume, fork and every non-interactive mode are excluded: a
 * recorded model change there is the user's own, and a subagent or one-shot run
 * must not pay for a catalogue fetch nobody sees.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { zdrState } from "../shared/model-tags";
import { type Route, rankRoutes } from "../shared/route-catalog";
import type { MixShares } from "../shared/session-workload";

/** Why pi started the session. */
export type StartReason = "startup" | "reload" | "new" | "resume" | "fork";

export function shouldPickOnStart(reason: StartReason): boolean {
  return reason === "startup" || reason === "new";
}

/**
 * Routes serving the same checkpoint as `modelId`. A route id is itself a model
 * id in pi, a source may name the checkpoint bare, and a router may prefix it
 * with a vendor segment, so all three shapes match.
 */
export function routesForModel(routes: readonly Route[], modelId: string): Route[] {
  return routes.filter(
    (route) => route.id === modelId || route.model === modelId || modelId.endsWith(`/${route.model}`),
  );
}

/** The rows the picker shows without `Ctrl+T`: a flex or batch price is not the
 * same service as the standard one, so it must not become the session default. */
export function standardTier(routes: readonly Route[]): Route[] {
  return routes.filter((route) => route.tier === undefined);
}

/** Routes whose host records nothing that would let content leave: no training, no
 * retention, no subprocessor or third-party reads, and no unrecorded answer. An
 * automatic pick never lands on anything else, whatever the project's policy allows:
 * reaching such a host is a person's decision, not a startup step nobody watched. */
function zdrRoutes(routes: readonly Route[]): Route[] {
  return routes.filter((route) => zdrState(route.handling) === "clean");
}

export function bestRouteForModel(routes: readonly Route[], modelId: string, shares?: MixShares): Route | undefined {
  return rankRoutes(zdrRoutes(standardTier(routesForModel(routes, modelId))), undefined, shares)[0]?.route;
}

export interface StartupPick {
  reason: StartReason;
  mode: ExtensionCommandContext["mode"];
  /** Stored preference, read behind the gate so a non-interactive start does no
   * I/O. */
  autoPick: () => boolean;
  /** The session's current model. */
  current: { id: string; provider: string };
  fetchRoutes(): Promise<Route[]>;
  /** Whatever is cached, without waiting on a fetch. */
  cachedRoutes(): Route[] | undefined;
  apply(route: Route): Promise<boolean>;
  notify(message: string, level?: "info" | "warning"): void;
  status(text: string | undefined): void;
  shares?(): MixShares | undefined;
}

/** Decide, fetch and apply. Returns the route it switched to, if any. */
export async function pickAtStartup(pick: StartupPick): Promise<Route | undefined> {
  if (!shouldPickOnStart(pick.reason) || pick.mode !== "tui" || !pick.autoPick()) return undefined;

  pick.status("router: fetching routes");
  let routes: Route[] = [];
  try {
    routes = await pick.fetchRoutes();
  } catch {
    routes = [];
  }
  const fresh = routes.length > 0;
  if (!fresh) routes = pick.cachedRoutes() ?? [];
  pick.status(undefined);

  const best = bestRouteForModel(routes, pick.current.id, routes.length > 0 ? pick.shares?.() : undefined);
  if (!best) return undefined;
  if (best.source === pick.current.provider && best.id === pick.current.id) return undefined;
  if (!(await pick.apply(best))) {
    pick.notify(`router: could not switch to ${best.id}`, "warning");
    return undefined;
  }
  pick.notify(`router: ${best.id} (${fresh ? "fresh" : "cached"})`, "info");
  return best;
}
