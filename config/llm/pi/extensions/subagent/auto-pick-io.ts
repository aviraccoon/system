/**
 * Parent-side wiring for subagent route auto-pick: reads the router preference
 * and the parent session pin, loads routes through the configured sources, and
 * resolves each target once. Failures fall back to literal targets so a router
 * catalogue cannot block a dispatch.
 */

import * as os from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { collectRoutes } from "../router/command";
import { sources } from "../router/sources";
import type { RouteSource } from "../router/sources/types";
import { parseRef } from "../shared/model-roles";
import type { Route } from "../shared/route-catalog";
import { type RoutePin, restorePin } from "../shared/route-pin";
import { pinAppliesToModel } from "../shared/route-select";
import { loadState, type RouterState, statePath } from "../shared/router-state";
import { loadSessionWorkload, type MixShares, workloadShares } from "../shared/session-workload";
import { needsRouteLookup, resolveAutoPickedTargets, targetRouteKey } from "./auto-pick";
import type { AttemptTarget } from "./target";

export interface RouteCurrent {
  id: string;
  provider: string;
  baseUrl?: string;
}

export interface PrepareAutoPickDeps {
  loadRouterState?: () => RouterState;
  parentPin?: (ctx: ExtensionContext) => RoutePin | undefined;
  sources?: readonly RouteSource[];
  loadRoutes?: (ctx: ExtensionContext, current: RouteCurrent) => Promise<Route[]>;
  shares?: () => MixShares | undefined;
  exclude?: ReadonlySet<string>;
}

/** Long enough for a slow catalogue, short enough that a dead router does not hold a dispatch. */
export const ROUTE_LOAD_TIMEOUT_MS = 8_000;

function defaultLoadRoutes(
  ctx: ExtensionContext,
  current: RouteCurrent,
  routeSources: readonly RouteSource[],
): Promise<Route[]> {
  return collectRoutes(routeSources, {
    fresh: false,
    signal: AbortSignal.timeout(ROUTE_LOAD_TIMEOUT_MS),
    current,
    apiKey: async (provider: string) => {
      try {
        return await ctx.modelRegistry.getApiKeyForProvider(provider);
      } catch {
        return undefined;
      }
    },
  }).then((result) => result.routes);
}

function currentModelForTargets(
  targets: readonly AttemptTarget[],
  state: RouterState,
  parentPin: RoutePin | undefined,
  ctx: ExtensionContext,
  routeSources: readonly RouteSource[],
): RouteCurrent | undefined {
  for (const target of targets) {
    const parsed = parseRef(target.ref);
    if (!parsed) continue;
    const model = ctx.modelRegistry.find(parsed.provider, parsed.modelId);
    if (!model) continue;
    if (
      parentPin &&
      parentPin.model === parsed.modelId &&
      pinAppliesToModel({ provider: model.provider, baseUrl: model.baseUrl }, routeSources)
    ) {
      continue;
    }
    if ((target.autoPick ?? state.subagentAutoPick) !== true) continue;
    return { id: model.id, provider: model.provider, baseUrl: model.baseUrl };
  }
  return undefined;
}

export async function prepareAttemptTargets(
  targets: readonly AttemptTarget[],
  ctx: ExtensionContext,
  deps: PrepareAutoPickDeps = {},
): Promise<AttemptTarget[]> {
  if (targets.length === 0) return [];
  const state = (deps.loadRouterState ?? (() => loadState(statePath(os.homedir()))))();
  const parentPin = deps.parentPin ? deps.parentPin(ctx) : restorePin(ctx.sessionManager.getBranch());
  const hasModel = (provider: string, id: string) => Boolean(ctx.modelRegistry.find(provider, id));
  const routeSources = deps.sources ?? sources;
  const baseUrlFor = (provider: string, id: string) => ctx.modelRegistry.find(provider, id)?.baseUrl;
  const base = {
    subagentAutoPick: state.subagentAutoPick,
    parentPin,
    hasModel,
    baseUrlFor,
    sources: routeSources,
    exclude: deps.exclude,
  };

  if (!needsRouteLookup(targets, state.subagentAutoPick, parentPin, { sources: routeSources, baseUrlFor })) {
    return resolveAutoPickedTargets(targets, { ...base, routes: [] });
  }

  const current = currentModelForTargets(targets, state, parentPin, ctx, routeSources);
  if (!current) return resolveAutoPickedTargets(targets, { ...base, routes: [] });

  let routes: Route[] = [];
  try {
    routes = await (deps.loadRoutes ?? ((c, current) => defaultLoadRoutes(c, current, routeSources)))(ctx, current);
  } catch {
    routes = [];
  }
  const shares = routes.length > 0 ? (deps.shares ?? (() => workloadShares(loadSessionWorkload())))() : undefined;
  return resolveAutoPickedTargets(targets, { ...base, routes, shares });
}

/** The next attempt's target after a retryable failure: an auto-picked route is
 * resolved again with failed routes excluded; a session pin or literal target
 * stays as it is. */
export async function retryAttemptTarget(
  rawTarget: AttemptTarget,
  initial: AttemptTarget | undefined,
  failedRoutes: ReadonlySet<string>,
  ctx: ExtensionContext,
  deps: PrepareAutoPickDeps = {},
): Promise<AttemptTarget> {
  if (!initial?.route || initial.route.source === "session" || failedRoutes.size === 0) {
    return initial ?? rawTarget;
  }
  const initialKey = targetRouteKey(initial);
  if (!initialKey || !failedRoutes.has(initialKey)) return initial;
  const [retried] = await prepareAttemptTargets([rawTarget], ctx, { ...deps, exclude: failedRoutes });
  return retried ?? rawTarget;
}
