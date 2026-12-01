import { describe, expect, test } from "bun:test";
import { dialogKey, indexAfterKey, indexAfterWheel } from "./dialog-keys";

describe("dialogKey", () => {
  test("maps the shared keys", () => {
    expect(dialogKey("\x1b")).toEqual({ kind: "escape" });
    expect(dialogKey("\r")).toEqual({ kind: "enter" });
    expect(dialogKey("\x7f")).toEqual({ kind: "backspace" });
    expect(dialogKey("\x15")).toEqual({ kind: "clear" });
    expect(dialogKey("a")).toEqual({ kind: "text", char: "a" });
  });

  test("maps only the chords it is given", () => {
    expect(dialogKey("\t", ["tab"])).toEqual({ kind: "chord", id: "tab" });
    expect(dialogKey("\t")).toEqual({ kind: "none" });
  });

  test("movement carries its direction", () => {
    expect(dialogKey("\x1b[A")).toEqual({ kind: "move", to: "up" });
    expect(dialogKey("\x1b[6~")).toEqual({ kind: "move", to: "pageDown" });
  });
});

describe("indexAfterKey", () => {
  test("moves stay on the list", () => {
    expect(indexAfterKey(0, 3, 2, { kind: "move", to: "up" })).toBe(0);
    expect(indexAfterKey(2, 3, 2, { kind: "move", to: "down" })).toBe(2);
    expect(indexAfterKey(0, 3, 2, { kind: "move", to: "pageDown" })).toBe(2);
    expect(indexAfterKey(1, 3, 2, { kind: "move", to: "home" })).toBe(0);
    expect(indexAfterKey(1, 3, 2, { kind: "move", to: "end" })).toBe(2);
  });

  test("a non-movement key leaves the row alone", () => {
    expect(indexAfterKey(1, 3, 2, { kind: "chord", id: "tab" })).toBe(1);
  });
});

describe("indexAfterWheel", () => {
  test("one notch moves one row and stops at the ends", () => {
    expect(indexAfterWheel(1, 5, -1)).toBe(0);
    expect(indexAfterWheel(1, 5, 1)).toBe(2);
    expect(indexAfterWheel(0, 5, -1)).toBe(0);
    expect(indexAfterWheel(4, 5, 1)).toBe(4);
  });

  test("a wheel event of any magnitude moves exactly one row", () => {
    expect(indexAfterWheel(1, 5, 3)).toBe(2);
    expect(indexAfterWheel(4, 5, -3)).toBe(3);
  });

  test("no rows changes nothing", () => {
    expect(indexAfterWheel(2, 0, 1)).toBe(2);
  });
});
