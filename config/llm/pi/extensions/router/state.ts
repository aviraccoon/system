/**
 * `/router` preferences that outlive one pi process: whether a fresh session
 * picks a route by itself.
 *
 * The file is a preference, never a policy: it can only turn off what the
 * picker offers anyway, and a missing, unreadable or malformed file leaves
 * auto-pick on.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RouterState {
  /** A fresh session picks the best route for its checkpoint. */
  autoPick: boolean;
}

export const DEFAULT_STATE: RouterState = { autoPick: true };

export function statePath(home: string): string {
  return join(home, ".pi", "agent", "state", "router.json");
}

export function parseState(raw: string): RouterState {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return DEFAULT_STATE;
    const autoPick = (parsed as { autoPick?: unknown }).autoPick;
    return { autoPick: typeof autoPick === "boolean" ? autoPick : DEFAULT_STATE.autoPick };
  } catch {
    return DEFAULT_STATE;
  }
}

export function loadState(file: string): RouterState {
  try {
    return parseState(readFileSync(file, "utf-8"));
  } catch {
    return DEFAULT_STATE;
  }
}

/** Best effort: a picker that cannot record a preference still picks. */
export function saveState(file: string, state: RouterState): boolean {
  const temp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, JSON.stringify(state));
    renameSync(temp, file);
    return true;
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Cleanup is best effort too; the preference is simply not remembered.
    }
    return false;
  }
}

/** The toggle as a pure step, so the key handler only wires it up. */
export function toggleAutoPick(state: RouterState): RouterState {
  return { ...state, autoPick: !state.autoPick };
}

export interface ToggleResult {
  state: RouterState;
  stored: boolean;
  /** What to tell the user when the store refused the write. */
  notice?: string;
}

/** Flip and persist in one step, reporting whether the store took it and what a
 * failure should say, so the key handler only renders. */
export function applyToggle(state: RouterState, save: (next: RouterState) => boolean): ToggleResult {
  const next = toggleAutoPick(state);
  const stored = save(next);
  return stored
    ? { state: next, stored }
    : { state: next, stored, notice: "router: could not store auto-pick; this process only" };
}
