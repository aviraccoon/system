/**
 * What the picker shows, separated from pi: filtering by scope and tier,
 * ordering by the three modes, the line for each row, and what a keystroke does
 * to the view.
 *
 * The key map is shared (`shared/dialog-keys.ts`); this module only decides what
 * this dialog's view does with each key, so it stays testable without a session.
 */

import type { DialogKey } from "../shared/dialog-keys";
import { formatRoute, type Route, rankRoutes } from "../shared/route-catalog";
import { costForMix, type MixShares } from "../shared/session-workload";
import { ROUTER_SHORTCUTS } from "./shortcuts";
import type { RouteSource } from "./sources/types";

export type SortMode = "score" | "price" | "speed";

export interface View {
  sort: SortMode;
  /** 0 is every source; n is the n-th source. */
  scope: number;
  /** Include non-standard service tiers. */
  allTiers: boolean;
  /** Case-insensitive substring over id, provider and checkpoint. */
  filter: string;
}

export const DEFAULT_VIEW: View = { sort: "score", scope: 0, allTiers: false, filter: "" };

const SORTS: readonly SortMode[] = ["score", "price", "speed"];

export function nextSort(sort: SortMode): SortMode {
  const index = SORTS.indexOf(sort);
  return SORTS[(index + 1) % SORTS.length];
}

/** The scope list: every source first, then each one. */
export function scopeOptions(sources: readonly RouteSource[]): Array<{ id: string; title: string }> {
  return [{ id: "", title: "all sources" }, ...sources.map((source) => ({ id: source.id, title: source.title }))];
}

export function nextScope(scope: number, count: number): number {
  return (scope + 1) % Math.max(count, 1);
}

export function scopeLabel(scope: number, sources: readonly RouteSource[]): string {
  const options = scopeOptions(sources);
  return options[Math.min(scope, options.length - 1)].title;
}

export function sortLabel(sort: SortMode): string {
  return sort === "score" ? "score" : sort === "price" ? "price" : "speed";
}

export interface ViewRow {
  route: Route;
  label: string;
}

/**
 * Filter and order for one view. Price is the cost at this machine's mix when
 * shares are known, so the price order and the score agree about what "cheaper"
 * means.
 */
export function buildRows(routes: Route[], view: View, sources: readonly RouteSource[], shares?: MixShares): ViewRow[] {
  const scope = scopeOptions(sources)[Math.min(view.scope, sources.length)];
  const scoped = routes.filter((route) => scope.id === "" || route.source === scope.id);
  const tiered = scoped.filter((route) => view.allTiers || route.tier === undefined);
  const needle = view.filter.trim().toLowerCase();
  const filtered =
    needle === ""
      ? tiered
      : tiered.filter((route) =>
          [route.id, route.model, route.provider].some((field) => field.toLowerCase().includes(needle)),
        );

  if (view.sort === "score") {
    return rankRoutes(filtered, undefined, shares).map((row) => ({
      route: row.route,
      label: `${row.score.toFixed(2)}  ${formatRoute(row.route)}`,
    }));
  }
  if (view.sort === "speed") {
    const ordered = [...filtered].sort(
      (a, b) => (b.tokensPerSecond ?? -1) - (a.tokensPerSecond ?? -1) || a.id.localeCompare(b.id),
    );
    return ordered.map((route) => ({ route, label: `      ${formatRoute(route)}` }));
  }
  const ordered = [...filtered].sort((a, b) => {
    const pa = shares ? costForMix(a, shares) : a.outputPerM;
    const pb = shares ? costForMix(b, shares) : b.outputPerM;
    return pa - pb || a.id.localeCompare(b.id);
  });
  return ordered.map((route) => ({ route, label: `      ${formatRoute(route)}` }));
}

/** The title line: what the list is, and what the toggles are set to. */
export function viewTitle(view: View, sources: readonly RouteSource[], count: number): string {
  const routes = `${count} route${count === 1 ? "" : "s"}`;
  const filter = view.filter === "" ? "" : ` · filter "${view.filter}"`;
  return `${routes}${filter} · sort ${sortLabel(view.sort)} · ${scopeLabel(view.scope, sources)} · ${view.allTiers ? "all tiers" : "standard tier"}`;
}

/** The view a keystroke leaves behind. Movement, Enter and Refresh leave it as it was. */
export function viewAfterKey(view: View, key: DialogKey, scopeCount: number): View {
  switch (key.kind) {
    case "escape":
      return view.filter === "" ? view : { ...view, filter: "" };
    case "backspace":
      return { ...view, filter: view.filter.slice(0, -1) };
    case "clear":
      return { ...view, filter: "" };
    case "text":
      return { ...view, filter: view.filter + key.char };
    case "chord":
      if (key.id === ROUTER_SHORTCUTS.sort) return { ...view, sort: nextSort(view.sort) };
      if (key.id === ROUTER_SHORTCUTS.scope) return { ...view, scope: nextScope(view.scope, scopeCount) };
      if (key.id === ROUTER_SHORTCUTS.tiers) return { ...view, allTiers: !view.allTiers };
      return view;
    default:
      return view;
  }
}
