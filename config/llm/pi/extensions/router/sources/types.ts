/**
 * A router as `/router` addresses it. The command knows only this shape: how a
 * router is reached, what its routes are called, and how to register it as a pi
 * provider when its routes are selectable by id.
 *
 * Adding a router is a module that produces one of these plus a line in
 * `sources/index.ts`; the command, the formatting and the failure messages stay
 * untouched.
 */

import type { PiModel, Route } from "../../shared/route-catalog";

/** The pi provider a source registers, when its model ids are callable as-is. */
export interface RouteSourceProvider {
  name: string;
  baseUrl: string;
  api: "openai-completions";
  models(): Promise<PiModel[]>;
}

export interface RouteQuery {
  /** Bypass every source's cache. */
  fresh?: boolean;
  signal?: AbortSignal;
}

export interface RouteSource {
  /** Router id, also the pi provider id. */
  id: string;
  /** What the picker and `/router` print. */
  title: string;
  provider?: RouteSourceProvider;
  routes(options?: RouteQuery): Promise<Route[]>;
  /** Routes from cache only, for a caller that must not wait. */
  cached?(): Route[] | undefined;
}
