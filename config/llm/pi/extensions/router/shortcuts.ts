/**
 * The dialog's chords, defined once so a hint cannot advertise a key the
 * handler ignores. No Ctrl+S: Enter applies the row, and a second chord for
 * "save" would be the same action under a name that means something else
 * everywhere else.
 */
import type { KeyId } from "@earendil-works/pi-tui";

export const ROUTER_SHORTCUTS = {
  /** Cycle the order: score, then price, then speed. */
  sort: "tab",
  /** Cycle the source scope: every router, then one at a time. */
  scope: "ctrl+a",
  /** Show or hide flex, priority, batch and economy rows. */
  tiers: "ctrl+t",
  /** Refetch every catalogue, bypassing the cache. */
  refresh: "ctrl+r",
  /** Turn the startup pick on or off; the choice is stored. */
  auto: "ctrl+p",
} as const satisfies Record<string, KeyId>;
