import { describe, expect, test } from "bun:test";
import {
  encodeRoutePinEnv,
  parsePinEntryData,
  parseRoutePinEnv,
  pinEntryData,
  ROUTER_PIN_ENTRY_TYPE,
  type RoutePin,
  restorePin,
  restorePinState,
} from "./route-pin";

const pin: RoutePin = { model: "acme/model-a", endpoint: "acme/fp8" };

describe("pin entries", () => {
  test("round-trips a pin and a clear", () => {
    expect(pinEntryData(pin)).toEqual({ pin });
    expect(parsePinEntryData(pinEntryData(pin))).toEqual(pin);
    expect(pinEntryData(undefined)).toEqual({ pin: null });
    expect(parsePinEntryData(pinEntryData(undefined))).toBeNull();
  });

  test("malformed data is ignored rather than read as a pin", () => {
    for (const data of [
      undefined,
      null,
      "pin",
      [],
      {},
      { pin: "x" },
      { pin: { model: "", endpoint: "x" } },
      { pin: { model: "x", endpoint: 4 } },
    ]) {
      expect(parsePinEntryData(data)).toBeUndefined();
    }
  });

  test("restores the latest entry on the branch and ignores other entries", () => {
    const entry = (data: unknown, customType = ROUTER_PIN_ENTRY_TYPE) => ({
      type: "custom",
      customType,
      data: pinEntryData(data as RoutePin | undefined),
    });
    expect(restorePin([])).toBeUndefined();
    expect(restorePin([entry(pin)])).toEqual(pin);
    expect(restorePin([entry(pin), entry(undefined)])).toBeUndefined();
    expect(restorePin([entry(undefined), entry(pin)])).toEqual(pin);
    expect(restorePin([{ type: "custom", customType: "other", data: pinEntryData(pin) }])).toBeUndefined();
  });

  test("restorePinState distinguishes an absent pin from an explicit clear", () => {
    const entry = (data: unknown) => ({
      type: "custom",
      customType: ROUTER_PIN_ENTRY_TYPE,
      data: pinEntryData(data as RoutePin | undefined),
    });
    expect(restorePinState([])).toEqual({ pin: undefined, found: false });
    expect(restorePinState([entry(pin)])).toEqual({ pin, found: true });
    expect(restorePinState([entry(pin), entry(undefined)])).toEqual({ pin: undefined, found: true });
    expect(
      restorePinState([
        { type: "custom", customType: ROUTER_PIN_ENTRY_TYPE, data: { pin: { model: "broken" } } },
        { type: "custom", customType: "other", data: pinEntryData(undefined) },
      ]),
    ).toEqual({ pin: undefined, found: false });
  });
});

describe("route pin env", () => {
  test("round-trips and rejects malformed values", () => {
    expect(parseRoutePinEnv(encodeRoutePinEnv(pin))).toEqual(pin);
    for (const raw of [undefined, "", "no", "[]", "{}", '{"model":""}', '{"model":"x","endpoint":4}']) {
      expect(parseRoutePinEnv(raw)).toBeUndefined();
    }
  });
});
