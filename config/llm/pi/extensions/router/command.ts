/**
 * Fetching routes across every source, separated from pi and from the view.
 *
 * A failing source must not hide the others, so failures come back beside the
 * rows instead of throwing: one router being down is a notice, not an empty
 * picker.
 */

import type { Route } from "../shared/route-catalog";
import type { RouteQuery, RouteSource } from "./sources/types";

export interface CollectedRoutes {
  routes: Route[];
  /** One line per source that failed, naming the source. */
  failures: string[];
}

/** Every query option is passed to every source; each source uses what it needs. */
export type CollectOptions = RouteQuery;

export async function collectRoutes(
  sources: readonly RouteSource[],
  options: CollectOptions = {},
): Promise<CollectedRoutes> {
  const results = await Promise.allSettled(sources.map((source) => source.routes(options)));
  const failures = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [`${sources[index].id}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`]
      : [],
  );
  const routes = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  return { routes, failures };
}
