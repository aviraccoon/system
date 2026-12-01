/**
 * Keys shared by the list dialogs: a keystroke reduced to an intent, and the
 * cursor that moves on a list. No dialog state lives here, so a host decides
 * what a "scope" or "tiers" key means.
 *
 * The filter is not modelled: a host reads `text`/`backspace` itself, because
 * what a character edits differs per dialog.
 */

import type { KeyId } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";

export type DialogKey =
  | { kind: "escape" }
  | { kind: "enter" }
  | { kind: "backspace" }
  | { kind: "clear" }
  | { kind: "text"; char: string }
  | { kind: "move"; to: "up" | "down" | "pageUp" | "pageDown" | "home" | "end" }
  | { kind: "chord"; id: KeyId }
  | { kind: "none" };

/** A chord a dialog declares itself, e.g. its sort or refresh key. */
export function dialogKey(data: string, chords: readonly KeyId[] = []): DialogKey {
  if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return { kind: "escape" };
  if (matchesKey(data, "enter")) return { kind: "enter" };
  if (matchesKey(data, "backspace")) return { kind: "backspace" };
  if (matchesKey(data, "ctrl+u")) return { kind: "clear" };
  for (const id of chords) {
    if (matchesKey(data, id)) return { kind: "chord", id };
  }
  for (const to of ["up", "down", "pageUp", "pageDown", "home", "end"] as const) {
    if (matchesKey(data, to)) return { kind: "move", to };
  }
  if (data.length === 1 && data >= " " && data !== "\x7f") return { kind: "text", char: data };
  return { kind: "none" };
}

/** The highlighted row after a keystroke, clamped to the rows that exist. */
export function indexAfterKey(index: number, rowCount: number, windowRows: number, key: DialogKey): number {
  if (key.kind !== "move" || rowCount === 0) return index;
  const last = rowCount - 1;
  switch (key.to) {
    case "up":
      return Math.max(0, index - 1);
    case "down":
      return Math.min(last, index + 1);
    case "pageUp":
      return Math.max(0, index - windowRows);
    case "pageDown":
      return Math.min(last, index + windowRows);
    case "home":
      return 0;
    case "end":
      return last;
  }
}

/** One wheel notch moves the highlight one row. pi-tui's sign is logical lines:
 * negative scrolls up. */
export function indexAfterWheel(index: number, rowCount: number, wheelDelta: number): number {
  if (rowCount === 0) return index;
  return Math.max(0, Math.min(rowCount - 1, index + (wheelDelta < 0 ? -1 : 1)));
}
