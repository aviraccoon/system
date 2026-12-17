/**
 * Route pin state shared by the router extension and the extensions that
 * consume routes: the session entry shape and the child-process transport.
 *
 * A pin names one model and one endpoint tag. Pin policy and request
 * application live in the router extension and its sources; this module only
 * stores, restores and transports the value.
 */

export interface RoutePin {
  model: string;
  endpoint: string;
}

export const ROUTER_PIN_ENTRY_TYPE = "router-pin";

export interface PinEntryData {
  pin: RoutePin | null;
}

export function pinEntryData(pin: RoutePin | undefined): PinEntryData {
  return { pin: pin ? { model: pin.model, endpoint: pin.endpoint } : null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `undefined` ignores a malformed entry; `null` is an explicit clear. */
export function parsePinEntryData(data: unknown): RoutePin | null | undefined {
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
export function restorePin(entries: readonly PinEntryLike[]): RoutePin | undefined {
  return restorePinState(entries).pin;
}

export interface RestoredPin {
  pin: RoutePin | undefined;
  /** True when the branch carries a valid pin or clear entry, even if it cleared the pin. */
  found: boolean;
}

export function restorePinState(entries: readonly PinEntryLike[]): RestoredPin {
  let pin: RoutePin | undefined;
  let found = false;
  for (const entry of entries) {
    if (entry?.type !== "custom" || entry.customType !== ROUTER_PIN_ENTRY_TYPE) continue;
    const parsed = parsePinEntryData(entry.data);
    if (parsed === undefined) continue;
    found = true;
    pin = parsed === null ? undefined : parsed;
  }
  return { pin, found };
}

/** Environment variable carrying one dispatch's pin into the child router. */
export const ROUTER_PIN_ENV = "PI_ROUTER_PIN";

export function encodeRoutePinEnv(pin: RoutePin): string {
  return JSON.stringify({ model: pin.model, endpoint: pin.endpoint });
}

/** Malformed or absent values leave the child unpinned. */
export function parseRoutePinEnv(raw: string | undefined): RoutePin | undefined {
  if (raw === undefined || raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const { model, endpoint } = parsed;
    if (typeof model !== "string" || model === "" || typeof endpoint !== "string" || endpoint === "") {
      return undefined;
    }
    return { model, endpoint };
  } catch {
    return undefined;
  }
}
