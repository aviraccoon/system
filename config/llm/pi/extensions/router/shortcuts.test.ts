import { describe, expect, test } from "bun:test";
import { ROUTER_SHORTCUTS } from "./shortcuts";

describe("ROUTER_SHORTCUTS", () => {
  test("no two actions share a chord", () => {
    const chords = Object.values(ROUTER_SHORTCUTS);
    expect(new Set(chords).size).toBe(chords.length);
  });

  test("ctrl chords are plain, so the dialog's own keys stay free", () => {
    for (const chord of Object.values(ROUTER_SHORTCUTS)) {
      if (chord.startsWith("ctrl+")) expect(chord).not.toContain("shift+");
    }
  });
});
