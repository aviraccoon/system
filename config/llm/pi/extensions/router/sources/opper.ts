/**
 * Opper's model catalogue: the HTTP read and the mapping to route rows and pi
 * model definitions. No pi imports, so the mapping is testable on its own.
 *
 * A concrete route id (`host/model`) fixes the host that serves it, so selecting
 * it pins the provider. Opper also exposes bare model ids (pools) where Opper
 * picks a provider itself; those are wired as pin-less routes beside the
 * concrete ones. The catalogue is also the only honest source for these prices.
 *
 * The query keeps the training and logging filters, so those two are settled before a
 * route arrives. What a host records about moderation and onward reading is carried on
 * the row, so the policy and the picker decide that from one set of facts.
 */

import { EU_MEMBER_STATES } from "../../shared/geo";
import type { AccessState, ModelHandling, ModerationState } from "../../shared/model-tags";
import { readCache, writeCache } from "../../shared/or-catalog";
import { type PiModel, pricePerMillion, type Route, sortRoutes } from "../../shared/route-catalog";
import type { RouteSource } from "./types";

const BASE = "https://api.opper.ai/v3/models";
const POOLS_URL = "https://api.opper.ai/v3/compat/models?type=pool";
const QUERY = "type=llm&inference_location=EU&training=no&logging=none&include=performance";
const PAGE_SIZE = 200;
const CACHE_NAME = "opper-models";
const POOLS_CACHE_NAME = "opper-pools";
const CACHE_TTL_MS = 1000 * 60 * 60;

/** When a fetched catalogue stops being valid: an hour, or the first row's
 * published price change inside that hour. A campaign can end mid-hour, and a
 * cached price would keep ranking on a number that is no longer billed. */
export function cacheExpiry(items: OpperItem[], now: number): number {
  const changes = items
    .map((item) => (item.next_price_change_at ? Date.parse(item.next_price_change_at) : NaN))
    .filter((at) => Number.isFinite(at) && at > now);
  const ttlEnd = now + CACHE_TTL_MS;
  return changes.length > 0 ? Math.min(ttlEnd, ...changes) : ttlEnd;
}

export interface OpperLog {
  info(message: string): void;
  warn(message: string): void;
}

/** The subset of a catalogue row this module reads. */
export interface OpperItem {
  id: string;
  name?: string;
  type?: string;
  model?: string;
  model_id?: string;
  context_window?: number;
  max_output_tokens?: number;
  quantization?: string;
  region?: string;
  capabilities?: string[];
  input_modalities?: string[];
  params?: { reasoning?: unknown };
  provider?: { slug?: string; display_name?: string; owner_country?: string };
  pricing?: {
    billing_unit?: string;
    input?: number[];
    output?: number[];
    cached_input?: number[];
  };
  compliance?: {
    inference_location?: string;
    training?: string;
    logging?: string;
    moderation?: string;
    third_party_access?: boolean | null;
    zdr?: { subprocessors?: boolean | null };
  };
  performance?: { tokens_per_second?: number; ttft_ms?: number };
  service_tier?: string;
  list_pricing?: { input?: number[]; output?: number[]; cached_input?: number[] };
  price_campaigns?: { discount_percent?: number; ends_at?: string; active?: boolean }[];
  recurring_price_windows?: { start?: string; end?: string; timezone?: string; discount_percent?: number }[];
  next_price_change_at?: string;
}

export interface OpperPage {
  models?: unknown;
  has_more?: boolean;
  next_offset?: number;
}

/** A bare-name pool row from `/v3/compat/models?type=pool`. */
export interface OpperPool {
  id: string;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
  architecture?: { input_modalities?: string[] };
  opper?: {
    display_name?: string;
    kind?: string;
    type?: string;
    members?: string[];
    capabilities?: string[];
    max_output_tokens?: number;
    reasoning?: { supported?: string[]; default?: string };
    zdr?: {
      logging?: boolean | null;
      moderation?: boolean | null;
      caching?: boolean | null;
      training?: boolean | null;
      subprocessors?: boolean | null;
    };
    region?: string;
    country?: string;
    gdpr_residency?: string;
  };
}

function firstPrice(value: number[] | undefined): number | undefined {
  const price = value?.[0];
  return typeof price === "number" && Number.isFinite(price) && price >= 0 ? price : undefined;
}

/** Token-priced chat routes only: a price in another billing unit (per image,
 * per minute) cannot be expressed as pi's per-million cost. */
export function isTokenPriced(item: OpperItem): boolean {
  if (item.type !== undefined && item.type !== "llm") return false;
  if (item.pricing?.billing_unit !== undefined && item.pricing.billing_unit !== "per_mtok") return false;
  return firstPrice(item.pricing?.input) !== undefined && firstPrice(item.pricing?.output) !== undefined;
}

/** The checkpoint a route serves, without the host: Opper's `model` key
 * (`deepseek-v4.1-flash-1017`). Falls back to the route id, which keeps two
 * undated and dated releases apart even when `model` is absent. */
export function canonicalModel(item: OpperItem): string {
  return item.model ?? item.model_id ?? item.id;
}

export function toRoute(item: OpperItem): Route | undefined {
  if (!isTokenPriced(item)) return undefined;
  const country = item.provider?.owner_country;
  if (country === undefined || !EU_MEMBER_STATES.has(country)) return undefined;
  const campaign = (item.price_campaigns ?? []).find(
    (entry) => entry.active !== false && entry.discount_percent !== undefined,
  );
  return {
    id: item.id,
    model: canonicalModel(item),
    source: "opper",
    provider: item.provider?.display_name ?? item.provider?.slug ?? "unknown",
    country,
    quant: item.quantization,
    handling: toHandling(item),
    tier: item.service_tier,
    inputPerM: firstPrice(item.pricing?.input) as number,
    outputPerM: firstPrice(item.pricing?.output) as number,
    cacheReadPerM: firstPrice(item.pricing?.cached_input),
    listInputPerM: firstPrice(item.list_pricing?.input),
    listOutputPerM: firstPrice(item.list_pricing?.output),
    discountPercent: campaign?.discount_percent,
    discountEndsAt: campaign?.ends_at,
    priceNote: windowNote(item.recurring_price_windows),
    tokensPerSecond: item.performance?.tokens_per_second,
    speedWindow: "1d",
    ttftMs: item.performance?.ttft_ms,
    contextLength: item.context_window,
  };
}

function windowNote(windows: OpperItem["recurring_price_windows"]): string | undefined {
  const first = windows?.find((window) => window.start !== undefined && window.end !== undefined);
  if (!first) return undefined;
  const discount = first.discount_percent === undefined ? "" : `${first.discount_percent}% `;
  return `${discount}${first.start}-${first.end} ${first.timezone ?? ""}`.trim();
}

export function toPiModel(item: OpperItem): PiModel | undefined {
  const route = toRoute(item);
  if (!route) return undefined;
  const contextWindow = item.context_window ?? 0;
  if (contextWindow <= 0) return undefined;
  const input = (item.input_modalities ?? ["text"]).filter(
    (modality): modality is "text" | "image" => modality === "text" || modality === "image",
  );
  return {
    id: route.id,
    name: `${item.name ?? route.model} (${route.provider})`,
    reasoning: item.params?.reasoning !== undefined,
    input: input.length > 0 ? input : ["text"],
    cost: {
      input: route.inputPerM,
      output: route.outputPerM,
      cacheRead: route.cacheReadPerM ?? route.inputPerM,
      cacheWrite: 0,
    },
    contextWindow,
    maxTokens: item.max_output_tokens ?? Math.min(contextWindow, 65536),
    handling: toHandling(item),
  };
}

/** The catalogue's own record of where this route runs and what its host keeps.
 *
 * This is the only place catalogue strings are read, so every magic value lives
 * here instead of leaking into the policy. Only the recorded safe answer passes:
 * a row that omits `training` or `logging` fails that axis, the same way an
 * unrecorded subprocessor answer does. */
export function toHandling(item: OpperItem): ModelHandling {
  const c = item.compliance;
  return {
    inferenceLocation: c?.inference_location ?? item.provider?.owner_country,
    trainsOnPrompts: c?.training !== "no",
    retainsPrompts: c?.logging !== "none",
    moderation: moderationOf(c?.moderation),
    subprocessors: accessOf(c?.zdr?.subprocessors),
    thirdParty: accessOf(c?.third_party_access),
  };
}

/** `flagged` is a classifier reviewing what it flags; any other recorded value,
 * including `mandatory`, means prompts are reviewed routinely. */
function moderationOf(value: string | undefined): ModerationState {
  if (value === undefined || value === "unknown") return "unrecorded";
  if (value === "none") return "off";
  if (value === "default_on") return "flagged";
  return "on";
}

function accessOf(value: boolean | null | undefined): AccessState {
  if (value === true) return "reads";
  if (value === false) return "none";
  return "unrecorded";
}

/** Pool compliance is the all-members summary; third-party access is not part of
 * it, so it stays unrecorded and no pool can qualify for an automatic pick. */
function poolHandling(pool: OpperPool): ModelHandling {
  const z = pool.opper?.zdr;
  return {
    inferenceLocation: pool.opper?.region ?? pool.opper?.gdpr_residency,
    trainsOnPrompts: z?.training !== false,
    retainsPrompts: z?.logging !== false,
    moderation: z?.moderation === false ? "off" : z?.moderation === true ? "on" : "unrecorded",
    subprocessors: accessOf(z?.subprocessors),
    thirdParty: "unrecorded",
  };
}

function buildPool(pool: OpperPool): { route: Route; handling: ModelHandling } | undefined {
  if (pool.opper?.kind !== "pool") return undefined;
  if (pool.opper.type !== undefined && pool.opper.type !== "llm") return undefined;
  const members = pool.opper.members ?? [];
  if (members.length === 0) return undefined;
  const inputPerM = pricePerMillion(pool.pricing?.prompt);
  const outputPerM = pricePerMillion(pool.pricing?.completion);
  if (inputPerM === undefined || outputPerM === undefined) return undefined;
  const handling = poolHandling(pool);
  return {
    handling,
    route: {
      id: pool.id,
      model: pool.id,
      source: "opper",
      provider: `pool (${members.length})`,
      country: pool.opper.region,
      handling,
      inputPerM,
      outputPerM,
      cacheReadPerM: pricePerMillion(pool.pricing?.input_cache_read),
      contextLength: pool.context_length,
      speedWindow: "1d",
    },
  };
}

/** Pin-less Opper pool routes: selecting the bare id lets Opper choose a member. */
export function toPoolRoutes(pools: OpperPool[]): Route[] {
  return pools.map((pool) => buildPool(pool)?.route).filter((route): route is Route => route !== undefined);
}

/** Pi model definitions for the usable pools; the bare id is callable as-is. */
export function toPoolPiModels(pools: OpperPool[]): PiModel[] {
  const byId = new Map<string, PiModel>();
  for (const pool of pools) {
    const built = buildPool(pool);
    if (!built) continue;
    const contextWindow = pool.context_length ?? 0;
    if (contextWindow <= 0) continue;
    const modalities = (pool.architecture?.input_modalities ?? ["text"]).filter(
      (modality): modality is "text" | "image" => modality === "text" || modality === "image",
    );
    const route = built.route;
    byId.set(route.id, {
      id: route.id,
      name: `${pool.opper?.display_name ?? route.id} (pool)`,
      reasoning:
        pool.opper?.reasoning !== undefined ||
        (pool.opper?.capabilities ?? []).some((capability) => capability === "reasoning" || capability === "thinking"),
      input: modalities.length > 0 ? modalities : ["text"],
      cost: {
        input: route.inputPerM,
        output: route.outputPerM,
        cacheRead: route.cacheReadPerM ?? route.inputPerM,
        cacheWrite: 0,
      },
      contextWindow,
      maxTokens: pool.opper?.max_output_tokens ?? Math.min(contextWindow, 65536),
      handling: built.handling,
    });
  }
  return [...byId.values()];
}

export function usablePools(rows: unknown): OpperPool[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is OpperPool => {
    if (typeof row !== "object" || row === null) return false;
    return typeof (row as { id?: unknown }).id === "string";
  });
}

/** Keep only rows the mapping can use; a malformed row must not take the whole
 * catalogue down. */
export function usableItems(rows: unknown): OpperItem[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is OpperItem => {
    if (typeof row !== "object" || row === null) return false;
    return typeof (row as { id?: unknown }).id === "string";
  });
}

function pageUrl(offset: number): string {
  return `${BASE}?${QUERY}&limit=${PAGE_SIZE}&offset=${offset}`;
}

async function fetchPage(offset: number, signal?: AbortSignal): Promise<OpperPage> {
  const response = await fetch(pageUrl(offset), { headers: { accept: "application/json" }, signal });
  if (!response.ok) throw new Error(`Opper catalogue request failed: ${response.status}`);
  return (await response.json()) as OpperPage;
}

/**
 * The catalogue, cached for an hour. Prices move on campaign boundaries and the
 * API carries `next_price_change_at` per row, so an hour is a compromise
 * between a stale session and a fetch per launch; `Ctrl+R` refetches.
 */
export async function fetchOpperCatalogue(
  options: { fresh?: boolean; signal?: AbortSignal; log?: OpperLog } = {},
): Promise<OpperItem[]> {
  const { fresh = false, signal, log } = options;
  if (!fresh) {
    const models = cachedItems();
    if (models !== undefined) {
      log?.info(`Using cached Opper catalogue (${models.length} routes)`);
      return models;
    }
  }
  log?.info("Fetching Opper catalogue");

  const items: OpperItem[] = [];
  let offset = 0;
  for (;;) {
    const page = await fetchPage(offset, signal);
    items.push(...usableItems(page.models));
    if (page.has_more !== true || typeof page.next_offset !== "number") break;
    if (page.next_offset <= offset) throw new Error("Opper catalogue pagination did not advance");
    offset = page.next_offset;
  }
  if (items.length === 0) {
    log?.warn("Opper catalogue returned no routes");
    return [];
  }
  writeCache(CACHE_NAME, { models: items, expiresAt: cacheExpiry(items, Date.now()) });
  return items;
}

/** The pools catalogue, cached for an hour like the concrete catalogue. */
export async function fetchOpperPools(
  options: { fresh?: boolean; signal?: AbortSignal; log?: OpperLog } = {},
): Promise<OpperPool[]> {
  const { fresh = false, signal, log } = options;
  if (!fresh) {
    const pools = cachedPoolItems();
    if (pools !== undefined) {
      log?.info(`Using cached Opper pools (${pools.length})`);
      return pools;
    }
  }
  log?.info("Fetching Opper pools");
  let response: Response;
  try {
    response = await fetch(POOLS_URL, { headers: { accept: "application/json" }, signal });
  } catch (error) {
    throw new Error(`Opper pools request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`Opper pools request failed: ${response.status}`);
  const body = (await response.json()) as { data?: unknown };
  const pools = usablePools(body.data);
  if (pools.length === 0) {
    log?.warn("Opper pools returned no routes");
    return [];
  }
  writeCache(POOLS_CACHE_NAME, { pools, expiresAt: Date.now() + CACHE_TTL_MS });
  return pools;
}

/** pi model definitions for the whole catalogue, de-duplicated by id because a
 * page boundary can repeat a row. */
export function toPiModels(items: OpperItem[]): PiModel[] {
  const byId = new Map<string, PiModel>();
  for (const item of items) {
    const model = toPiModel(item);
    if (model) byId.set(model.id, model);
  }
  return [...byId.values()];
}

/** Every usable route in the catalogue, cheapest input first. Narrowing happens
 * in the dialog, so a source returns the whole set. */
export function toRoutes(items: OpperItem[]): Route[] {
  return sortRoutes(items.map(toRoute).filter((route): route is Route => route !== undefined));
}

/** The catalogue as last written, for a caller that must not wait on a fetch.
 * Undefined when nothing usable is cached, including a stored expiry that has
 * passed. */
export function cachedRoutes(): Route[] | undefined {
  const models = cachedItems();
  if (models === undefined) return undefined;
  const pools = cachedPoolItems() ?? [];
  return sortRoutes([...toRoutes(models), ...toPoolRoutes(pools)]);
}

function cachedPoolItems(): OpperPool[] | undefined {
  const cached = readCache<{ pools: OpperPool[]; expiresAt?: number }>(POOLS_CACHE_NAME, CACHE_TTL_MS);
  if (
    cached === null ||
    !Array.isArray(cached.pools) ||
    cached.pools.length === 0 ||
    (cached.expiresAt ?? 0) <= Date.now()
  ) {
    return undefined;
  }
  return cached.pools;
}

function cachedItems(): OpperItem[] | undefined {
  const cached = readCache<{ models: OpperItem[]; expiresAt?: number }>(CACHE_NAME, CACHE_TTL_MS);
  if (
    cached === null ||
    !Array.isArray(cached.models) ||
    cached.models.length === 0 ||
    (cached.expiresAt ?? 0) <= Date.now()
  ) {
    return undefined;
  }
  return cached.models;
}

export const opper: RouteSource = {
  id: "opper",
  title: "Opper",
  provider: {
    name: "Opper",
    baseUrl: "https://api.opper.ai/v3/compat",
    api: "openai-completions",
    models: async () => {
      const { items, pools } = await loadCatalogue();
      return [...toPiModels(items), ...toPoolPiModels(pools)];
    },
  },
  routes: async (options = {}) => {
    const { items, pools } = await loadCatalogue(options);
    return sortRoutes([...toRoutes(items), ...toPoolRoutes(pools)]);
  },
  cached: cachedRoutes,
};

async function loadCatalogue(
  options: { fresh?: boolean; signal?: AbortSignal; log?: OpperLog } = {},
): Promise<{ items: OpperItem[]; pools: OpperPool[] }> {
  const [items, pools] = await Promise.all([
    fetchOpperCatalogue(options),
    fetchOpperPools(options).catch((error) => {
      options.log?.warn(`Opper pools unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return [] as OpperPool[];
    }),
  ]);
  return { items, pools };
}
