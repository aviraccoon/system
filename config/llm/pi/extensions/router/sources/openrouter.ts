/**
 * OpenRouter endpoints as router routes: the global ZDR catalogue supplies rows
 * for every model, the current OpenRouter model's full endpoint list adds its
 * non-ZDR endpoints, and `/providers` supplies the headquarters country. Stats
 * need the OpenRouter key; without one the current model's rows carry an unknown
 * ZDR state and no speed.
 *
 * One row is one endpoint tag, the slug `provider.only` accepts, so quant,
 * region and tier pin exactly. Service tiers stay separate rows and the dialog's
 * standard-tier view hides the non-standard ones.
 */

import {
  buildZdrCatalog,
  ENDPOINT_CACHE_TTL,
  type EndpointFetch,
  fetchModelEndpoints,
  fetchProviders,
  fetchZdrCatalog,
  isProviderPayload,
  isZdrEndpoint,
  isZdrPayload,
  type OREndpoint,
  type ORProvider,
  type OrCatalogLog,
  providerSlug,
  readCache,
  type ZdrCatalog,
} from "../../shared/or-catalog";
import { pricePerMillion, type Route } from "../../shared/route-catalog";
import type { RouteSource } from "./types";

const silentLog: OrCatalogLog = { info: () => {}, warn: () => {} };

export interface Pin {
  model: string;
  endpoint: string;
}

export const PIN_ENTRY_TYPE = "router-pin";
const ZDR_SETTINGS_URL = "https://openrouter.ai/settings/privacy";

/** True for any provider routed through OpenRouter: the built-in provider or a
 * self-configured one such as `openrouter-sidecar` or a custom base URL. */
export function isOpenRouterModel(model: { provider?: string; baseUrl?: string } | undefined): boolean {
  if (!model) return false;
  if (model.provider?.startsWith("openrouter")) return true;
  return model.baseUrl?.includes("openrouter.ai") === true;
}

/** The pin when it belongs to this model and the model routes through OpenRouter. */
export function activePin(
  pin: Pin | undefined,
  model: { id?: string; provider?: string; baseUrl?: string } | undefined,
): Pin | undefined {
  if (!pin || !isOpenRouterModel(model)) return undefined;
  return model?.id === pin.model ? pin : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merge the pin into the routing object pi built from `compat.openRouterRouting`,
 * keeping every configured key (`zdr`, `data_collection`, `sort`, throughput
 * floors). `require_parameters` turns a pinned endpoint that lacks a parameter
 * pi sends, such as tools, into an explicit failure instead of silently dropping
 * the parameter.
 */
export function applyPin(payload: unknown, pin: Pin | undefined): unknown {
  if (!pin || !isRecord(payload)) return payload;
  const routing = isRecord(payload.provider) ? { ...payload.provider } : {};
  routing.only = [pin.endpoint];
  routing.allow_fallbacks = false;
  routing.require_parameters = true;
  return { ...payload, provider: routing };
}

/** True when the composed model asserts OpenRouter's zero-data-retention filter.
 * Takes `unknown`: pi's model `compat` is a union whose members do not all
 * carry the routing field. */
export function zdrAsserted(model: unknown): boolean {
  const compat = (model as { compat?: unknown } | undefined)?.compat;
  if (typeof compat !== "object" || compat === null) return false;
  const routing = (compat as Record<string, unknown>).openRouterRouting;
  if (typeof routing !== "object" || routing === null) return false;
  return (routing as Record<string, unknown>).zdr === true;
}

export interface PinCandidate {
  model: string;
  endpoint: string;
  label: string;
  zdrEligible?: boolean;
  safetyRetention?: boolean;
}

export type PinVerdict = { ok: true; warning?: string } | { ok: false; reason: string };

/** Refuse an endpoint the catalogue marks non-ZDR when the model asserts zdr:
 * OpenRouter filters on the data policy before `only`, so every request would
 * fail with a 404. Unknown eligibility (no ZDR catalogue) applies with a warning. */
export function pinVerdict(candidate: PinCandidate, assertsZdr: boolean): PinVerdict {
  if (!assertsZdr) return { ok: true };
  if (candidate.zdrEligible === false) {
    return {
      ok: false,
      reason: `${candidate.label} is not ZDR-eligible and ${candidate.model} asserts zdr, so every request would fail with 404; policy: ${ZDR_SETTINGS_URL}`,
    };
  }
  if (candidate.zdrEligible === undefined) {
    return { ok: true, warning: `${candidate.label}: ZDR eligibility unknown, pin applied unchecked` };
  }
  return { ok: true };
}

/** The custom entry stored on every pin and clear. */
export interface PinEntryData {
  pin: Pin | null;
}

export function pinEntryData(pin: Pin | undefined): PinEntryData {
  return { pin: pin ? { model: pin.model, endpoint: pin.endpoint } : null };
}

/** `undefined` ignores a malformed entry; `null` is an explicit clear. */
export function parsePinEntryData(data: unknown): Pin | null | undefined {
  if (!isRecord(data) || !("pin" in data)) return undefined;
  if (data.pin === null) return null;
  if (!isRecord(data.pin)) return undefined;
  const { model, endpoint } = data.pin;
  if (typeof model !== "string" || model === "" || typeof endpoint !== "string" || endpoint === "") {
    return undefined;
  }
  return { model, endpoint };
}

export interface PinEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
}

/** The pin left by the latest pin or clear entry on the session branch. */
export function restorePin(entries: readonly PinEntryLike[]): Pin | undefined {
  let pin: Pin | undefined;
  for (const entry of entries) {
    if (entry?.type !== "custom" || entry.customType !== PIN_ENTRY_TYPE) continue;
    const parsed = parsePinEntryData(entry.data);
    if (parsed === undefined) continue;
    pin = parsed === null ? undefined : parsed;
  }
  return pin;
}

/** The data-policy rejection this pin can cause, as an assistant error. */
export function isDataPolicyRefusal(message: unknown): boolean {
  const m = message as { role?: string; errorMessage?: string };
  return m.role === "assistant" && m.errorMessage?.includes("No endpoints found matching your data policy") === true;
}

export function dataPolicyRefusalNotice(pin: Pin): string {
  return `OpenRouter rejected the pinned endpoint ${pin.endpoint} under its data policy; clear the pin from the picker in /router.`;
}

/** The provider a route resolves under: an endpoint route stays on the current
 * OpenRouter-backed provider when it serves the same model, otherwise the
 * source's provider id is used. */
export function routeProviderId(
  route: { source: string; id: string; pin?: string },
  currentModel: { provider?: string; baseUrl?: string } | undefined,
  hasModel: (provider: string, id: string) => boolean,
): string {
  if (
    route.pin !== undefined &&
    currentModel &&
    isOpenRouterModel(currentModel) &&
    currentModel.provider &&
    hasModel(currentModel.provider, route.id)
  ) {
    return currentModel.provider;
  }
  return route.source;
}

function checkpointOf(modelId: string): string {
  const slash = modelId.lastIndexOf("/");
  return slash === -1 ? modelId : modelId.slice(slash + 1);
}

function quantOf(value: string | null | undefined): string | undefined {
  return value && value !== "unknown" ? value : undefined;
}

function finite(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface BuildRoutesInput {
  /** Global `/endpoints/zdr` rows: ZDR-eligible across all models. */
  zdr: OREndpoint[];
  /** The current OpenRouter model's full endpoint list, when available. */
  current?: OREndpoint[];
  currentModelId?: string;
  providers: ORProvider[];
  /** Whether the ZDR catalogue loaded; false leaves current-model rows unknown. */
  zdrKnown: boolean;
  /** The indexed catalogue, when classifying current endpoints against tag-only rows. */
  zdrCatalog?: ZdrCatalog;
}

export function buildRoutes(input: BuildRoutesInput): Route[] {
  const providerBySlug = new Map(input.providers.map((provider) => [provider.slug, provider]));
  const byKey = new Map<string, Route>();

  const add = (
    endpoint: OREndpoint,
    fallbackModelId: string | undefined,
    zdrEligible?: boolean,
    safetyRetention?: boolean,
  ): void => {
    const modelId = endpoint.model_id ?? fallbackModelId;
    if (!modelId || !endpoint.tag) return;
    const inputPerM = pricePerMillion(endpoint.pricing?.prompt);
    const outputPerM = pricePerMillion(endpoint.pricing?.completion);
    if (inputPerM === undefined || outputPerM === undefined) return;
    const key = `${modelId}|${endpoint.tag}`;
    if (byKey.has(key)) return;
    const provider = providerBySlug.get(providerSlug(endpoint));
    byKey.set(key, {
      id: modelId,
      model: checkpointOf(modelId),
      source: "openrouter",
      provider: endpoint.provider_name || "unknown",
      country: provider?.headquarters ?? undefined,
      quant: quantOf(endpoint.quantization),
      tier: endpoint.service_tier || undefined,
      inputPerM,
      outputPerM,
      cacheReadPerM: pricePerMillion(endpoint.pricing?.input_cache_read),
      tokensPerSecond: finite(endpoint.throughput_last_30m?.p50),
      speedWindow: "30m",
      ttftMs: finite(endpoint.latency_last_30m?.p50),
      contextLength: endpoint.context_length,
      pin: endpoint.tag,
      zdrEligible,
      safetyRetention: zdrEligible === true ? (safetyRetention ?? endpoint.safety_retention === true) : undefined,
      up: endpoint.status === 0,
    });
  };

  for (const endpoint of input.zdr) add(endpoint, undefined, true, endpoint.safety_retention === true);
  for (const endpoint of input.current ?? []) {
    if (!input.zdrCatalog) {
      add(endpoint, input.currentModelId, input.zdrKnown ? false : undefined);
      continue;
    }
    const modelId = endpoint.model_id ?? input.currentModelId;
    if (!modelId) continue;
    const eligible =
      input.zdrCatalog.tags.size > 0 ? isZdrEndpoint(input.zdrCatalog, { ...endpoint, model_id: modelId }) : undefined;
    const row =
      input.zdrCatalog.byModel.get(modelId)?.find((candidate) => candidate.tag === endpoint.tag) ??
      input.zdrCatalog.endpoints.find((candidate) => !candidate.model_id && candidate.tag === endpoint.tag);
    add(endpoint, input.currentModelId, eligible, row?.safety_retention === true);
  }

  return [...byKey.values()].sort(
    (a, b) =>
      a.id.localeCompare(b.id) || (a.pin ?? "").localeCompare(b.pin ?? "") || a.provider.localeCompare(b.provider),
  );
}

function fetchableSlug(modelId: string | undefined): string | undefined {
  if (!modelId || modelId.startsWith("~")) return undefined;
  const parts = modelId.split("/");
  return parts.length === 2 && parts.every((part) => part.length > 0) ? modelId : undefined;
}

async function safeKey(
  options: { apiKey?(provider: string): Promise<string | undefined> },
  provider: string,
): Promise<string | undefined> {
  if (!options.apiKey) return undefined;
  try {
    return await options.apiKey(provider);
  } catch {
    return undefined;
  }
}

function cachedOpenRouterRoutes(current?: { id: string; provider: string; baseUrl?: string }): Route[] | undefined {
  const cachedZdr = readCache<{ endpoints?: unknown }>("or-zdr-endpoints", ENDPOINT_CACHE_TTL);
  const zdrEndpoints = isZdrPayload(cachedZdr?.endpoints) ? cachedZdr.endpoints : undefined;
  const cachedProviders = readCache<{ providers?: unknown }>("or-providers");
  const providers = isProviderPayload(cachedProviders?.providers) ? cachedProviders.providers : [];
  const slug = current && isOpenRouterModel(current) ? fetchableSlug(current.id) : undefined;
  let currentEndpoints: OREndpoint[] | undefined;
  if (slug) {
    const cached = readCache<EndpointFetch>(`or-endpoints-${slug.replace(/\//g, "__")}`, ENDPOINT_CACHE_TTL);
    if (Array.isArray(cached?.eps) && cached.eps.length > 0) currentEndpoints = cached.eps;
  }
  if (zdrEndpoints === undefined && currentEndpoints === undefined) return undefined;
  const zdrCatalog = zdrEndpoints ? buildZdrCatalog(zdrEndpoints) : undefined;
  return buildRoutes({
    zdr: zdrEndpoints ?? [],
    zdrCatalog,
    current: currentEndpoints,
    currentModelId: slug,
    providers,
    zdrKnown: zdrCatalog !== undefined && zdrCatalog.tags.size > 0,
  });
}

export const openrouter: RouteSource = {
  cached: cachedOpenRouterRoutes,
  id: "openrouter",
  title: "OpenRouter",
  routes: async (options = {}) => {
    const log = options.log ?? silentLog;
    const current = options.current;
    const currentIsOpenRouter = isOpenRouterModel(current);
    const keyProvider = currentIsOpenRouter && current ? current.provider : "openrouter";
    let key = await safeKey(options, keyProvider);
    if (!key && keyProvider !== "openrouter") key = await safeKey(options, "openrouter");
    const currentSlug = currentIsOpenRouter ? fetchableSlug(current?.id) : undefined;

    const [zdr, providers, currentEndpoints] = await Promise.all([
      fetchZdrCatalog({ key, log, fresh: options.fresh, signal: options.signal }),
      fetchProviders({ log, fresh: options.fresh, signal: options.signal }),
      currentSlug
        ? fetchModelEndpoints(currentSlug, { key, log, fresh: options.fresh, signal: options.signal })
            .then((fetched) => fetched.eps)
            .catch((error) => {
              log.warn(
                `Warning: could not fetch endpoints for ${currentSlug}: ${error instanceof Error ? error.message : String(error)}`,
              );
              return undefined;
            })
        : Promise.resolve(undefined),
    ]);

    return buildRoutes({
      zdr: zdr.endpoints,
      zdrCatalog: zdr,
      current: currentEndpoints,
      currentModelId: currentSlug,
      providers,
      zdrKnown: zdr.tags.size > 0,
    });
  },
};
