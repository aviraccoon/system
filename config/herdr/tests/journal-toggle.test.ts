import { describe, expect, test } from "bun:test";
import { toggleAction } from "../mods/journal-toggle/core.js";

describe("toggleAction", () => {
  test("a hidden journal column is shown", () => {
    expect(toggleAction(true)).toEqual({ command: "layout.show", args: { id: "journal" } });
  });

  test("a visible or unknown state hides the journal column", () => {
    expect(toggleAction(false)).toEqual({ command: "layout.hide", args: { id: "journal" } });
    expect(toggleAction(undefined)).toEqual({ command: "layout.hide", args: { id: "journal" } });
  });
});
