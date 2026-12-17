/**
 * Route selection shared by the router picker and automatic picks. Pure over
 * routes from any source: no source or provider is named here.
 */

import { zdrState } from "./model-tags";
import { type Route, rankRoutes } from "./route-catalog";
import type { MixShares } from "./session-workload";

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
 * same service as the standard one, so it must not become the default. */
export function standardTier(routes: readonly Route[]): Route[] {
  return routes.filter((route) => route.tier === undefined);
}

/** Routes an automatic pick may land on. A route with recorded handling must be
 * clean on every axis; an endpoint-pinned route must be ZDR-eligible and not use
 * Safety Retention, the same split as `zdr` vs `zdr-safety`. An automatic pick
 * never lands on anything else: reaching such a host is a person's decision. */
function zdrRoutes(routes: readonly Route[]): Route[] {
  return routes.filter(
    (route) =>
      route.up !== false &&
      (route.pin === undefined
        ? zdrState(route.handling) === "clean"
        : route.zdrEligible === true && route.safetyRetention !== true),
  );
}

/** Candidate routes for an automatic pick, best first. */
export function rankedAutoRoutes(routes: readonly Route[], modelId: string, shares?: MixShares): Route[] {
  return rankRoutes(zdrRoutes(standardTier(routesForModel(routes, modelId))), undefined, shares).map(
    (scored) => scored.route,
  );
}

export function bestRouteForModel(routes: readonly Route[], modelId: string, shares?: MixShares): Route | undefined {
  return rankedAutoRoutes(routes, modelId, shares)[0];
}

/** Target model facts a source needs to decide whether its pin applies. */
export interface RouteTargetModel {
  provider: string;
  baseUrl?: string;
}

/** Source-side pin compatibility: whether an endpoint pin applies to a model on
 * another provider id. Unset matches only the source's own provider id. */
export interface RouteSourcePinPolicy {
  id: string;
  appliesPinTo?(model: RouteTargetModel): boolean;
}

export function sourceAcceptsPin(target: RouteTargetModel, source: RouteSourcePinPolicy): boolean {
  return source.appliesPinTo ? source.appliesPinTo(target) : source.id === target.provider;
}

/** Whether any source's endpoint pin applies to the target model. */
export function pinAppliesToModel(target: RouteTargetModel, sources: readonly RouteSourcePinPolicy[]): boolean {
  return sources.some((source) => sourceAcceptsPin(target, source));
}

/** The provider id a route resolves under for a target model. A pin-based
 * route names a model and pins an upstream endpoint in the request, so the
 * target provider keeps its own provider only when the route's source applies
 * its pin to that model; a concrete route names its host in the id and resolves
 * through the route's source provider. */
export function routeProviderFor(
  route: Pick<Route, "id" | "pin" | "source">,
  target: RouteTargetModel | undefined,
  hasModel: (provider: string, id: string) => boolean,
  sources: readonly RouteSourcePinPolicy[],
): string {
  if (route.pin !== undefined && target) {
    const source = sources.find((candidate) => candidate.id === route.source);
    if (source && sourceAcceptsPin(target, source) && hasModel(target.provider, route.id)) return target.provider;
  }
  return route.source;
}
