/**
 * Route auto-pick for subagent targets. Pure: the caller supplies the routes,
 * the router-wide default and the target's own override.
 *
 * Precedence for a target:
 *   1. a stored parent-session pin for the target's model
 *   2. the best eligible route for the model when auto-pick is on
 *   3. the target's literal ref
 */

import { parseRef } from "../shared/model-roles";
import type { Route } from "../shared/route-catalog";
import type { RoutePin } from "../shared/route-pin";
import {
  pinAppliesToModel,
  type RouteSourcePinPolicy,
  type RouteTargetModel,
  rankedAutoRoutes,
  routeProviderFor,
} from "../shared/route-select";
import type { MixShares } from "../shared/session-workload";
import type { AttemptRoute, AttemptTarget } from "./target";

export interface AutoPickOptions {
  /** Router-wide default for targets that do not set autoPick. */
  subagentAutoPick: boolean;
  /** Session pin restored from the parent session, inherited by a matching model. */
  parentPin?: RoutePin;
  routes: readonly Route[];
  shares?: MixShares;
  hasModel: (provider: string, id: string) => boolean;
  baseUrlFor?: (provider: string, id: string) => string | undefined;
  sources?: readonly RouteSourcePinPolicy[];
  /** Routes already tried by an earlier attempt; skipped when retrying. */
  exclude?: ReadonlySet<string>;
}

/** Identity of one resolved candidate, so retries can skip it. */
export function routeKey(route: Pick<Route, "source" | "id" | "pin">, provider: string): string {
  return `${route.source}|${provider}/${route.id}|${route.pin ?? ""}`;
}

/** Identity of the route a target runs, or undefined for a literal or session-pinned target. */
export function targetRouteKey(target: AttemptTarget): string | undefined {
  if (!target.route || target.route.source === "session") return undefined;
  return `${target.route.source}|${target.ref}|${target.route.pin ?? ""}`;
}

function parsedModel(target: AttemptTarget): { provider: string; modelId: string } | undefined {
  return parseRef(target.ref) ?? undefined;
}

function targetModelFor(
  target: AttemptTarget,
  options: Pick<AutoPickOptions, "baseUrlFor">,
): RouteTargetModel | undefined {
  const parsed = parsedModel(target);
  if (!parsed) return undefined;
  return { provider: parsed.provider, baseUrl: options.baseUrlFor?.(parsed.provider, parsed.modelId) };
}

function routeLookupNeeded(
  target: AttemptTarget,
  defaultEnabled: boolean,
  parentPin: RoutePin | undefined,
  options: Pick<AutoPickOptions, "sources" | "baseUrlFor"> = {},
): boolean {
  const parsed = parsedModel(target);
  if (!parsed) return false;
  if (
    parentPin &&
    parentPin.model === parsed.modelId &&
    pinAppliesToModel(targetModelFor(target, options) ?? { provider: parsed.provider }, options.sources ?? [])
  ) {
    return false;
  }
  return (target.autoPick ?? defaultEnabled) === true;
}

export function needsRouteLookup(
  targets: readonly AttemptTarget[],
  defaultEnabled: boolean,
  parentPin?: RoutePin,
  options: Pick<AutoPickOptions, "sources" | "baseUrlFor"> = {},
): boolean {
  return targets.some((target) => routeLookupNeeded(target, defaultEnabled, parentPin, options));
}

export function resolveTarget(target: AttemptTarget, options: AutoPickOptions): AttemptTarget {
  const parsed = parsedModel(target);
  if (!parsed) return target;
  const targetModel = targetModelFor(target, options) ?? { provider: parsed.provider };

  if (
    options.parentPin &&
    options.parentPin.model === parsed.modelId &&
    pinAppliesToModel(targetModel, options.sources ?? [])
  ) {
    return {
      ...target,
      pin: options.parentPin,
      route: { source: "session", provider: "", pin: options.parentPin.endpoint },
    };
  }

  if (!(target.autoPick ?? options.subagentAutoPick)) return target;

  for (const candidate of rankedAutoRoutes(options.routes, parsed.modelId, options.shares)) {
    const provider = routeProviderFor(candidate, targetModel, options.hasModel, options.sources ?? []);
    if (options.exclude?.has(routeKey(candidate, provider))) continue;
    const route: AttemptRoute = { source: candidate.source, provider: candidate.provider };
    if (candidate.pin !== undefined) route.pin = candidate.pin;
    const next: AttemptTarget = { ref: `${provider}/${candidate.id}`, route };
    if (target.thinking !== undefined) next.thinking = target.thinking;
    if (target.autoPick !== undefined) next.autoPick = target.autoPick;
    if (candidate.pin !== undefined) next.pin = { model: candidate.id, endpoint: candidate.pin };
    return next;
  }

  return target;
}

export function resolveAutoPickedTargets(targets: readonly AttemptTarget[], options: AutoPickOptions): AttemptTarget[] {
  return targets.map((target) => resolveTarget(target, options));
}
