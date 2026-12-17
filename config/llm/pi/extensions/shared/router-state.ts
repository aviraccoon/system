/**
 * Router preferences that outlive one pi process: whether a fresh interactive
 * session picks a route by itself, and whether subagent dispatches resolve
 * their targets through route auto-pick.
 *
 * The file is a preference, never a policy: it can only turn off what the
 * picker offers anyway, and a missing, unreadable or malformed file leaves
 * both auto-picks on.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RouterState {
  /** A fresh session picks the best route for its checkpoint. */
  autoPick: boolean;
  /** Subagent targets resolve through route auto-pick unless overridden. */
  subagentAutoPick: boolean;
}

export const DEFAULT_STATE: RouterState = { autoPick: true, subagentAutoPick: true };

export function statePath(home: string): string {
  return join(home, ".pi", "agent", "state", "router.json");
}

function booleanField(parsed: Record<string, unknown>, key: keyof RouterState, fallback: boolean): boolean {
  const value = parsed[key];
  return typeof value === "boolean" ? value : fallback;
}

export function parseState(raw: string): RouterState {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return DEFAULT_STATE;
    const fields = parsed as Record<string, unknown>;
    return {
      autoPick: booleanField(fields, "autoPick", DEFAULT_STATE.autoPick),
      subagentAutoPick: booleanField(fields, "subagentAutoPick", DEFAULT_STATE.subagentAutoPick),
    };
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

/** The session-startup toggle as a pure step, so the key handler only wires it up. */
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
