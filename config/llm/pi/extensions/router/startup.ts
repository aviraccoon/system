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
import { type Route, routeReference } from "../shared/route-catalog";
import { bestRouteForModel } from "../shared/route-select";
import type { MixShares } from "../shared/session-workload";

export { bestRouteForModel, routesForModel, standardTier } from "../shared/route-select";

/** Why pi started the session. */
export type StartReason = "startup" | "reload" | "new" | "resume" | "fork";

export function shouldPickOnStart(reason: StartReason): boolean {
  return reason === "startup" || reason === "new";
}

export interface StartupPick {
  reason: StartReason;
  mode: ExtensionCommandContext["mode"];
  /** Stored preference, read behind the gate so a non-interactive start does no
   * I/O. */
  autoPick: () => boolean;
  /** The session's current model, and the endpoint pin active on it when one is. */
  current: { id: string; provider: string; pin?: string };
  /** Whether applying the route leaves the session's model unchanged, when the
   * caller can resolve the target provider itself. */
  sameModel?(route: Route): boolean;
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
  const sameModel = pick.sameModel
    ? pick.sameModel(best)
    : best.source === pick.current.provider && best.id === pick.current.id;
  const samePin = best.pin === undefined || best.pin === pick.current.pin;
  if (sameModel && samePin) return undefined;
  if (!(await pick.apply(best))) {
    pick.notify(`router: could not switch to ${routeReference(best)}`, "warning");
    return undefined;
  }
  pick.notify(`router: ${routeReference(best)} (${fresh ? "fresh" : "cached"})`, "info");
  return best;
}
