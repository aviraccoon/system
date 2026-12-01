import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyToggle,
  DEFAULT_STATE,
  loadState,
  parseState,
  type RouterState,
  saveState,
  statePath,
  toggleAutoPick,
} from "./state";

describe("parseState", () => {
  test("a missing or malformed file keeps auto-pick on", () => {
    expect(parseState("")).toEqual(DEFAULT_STATE);
    expect(parseState("not json")).toEqual(DEFAULT_STATE);
    expect(parseState("[]")).toEqual(DEFAULT_STATE);
    expect(parseState('{"autoPick":"no"}')).toEqual(DEFAULT_STATE);
  });

  test("reads the stored boolean", () => {
    expect(parseState('{"autoPick":false}')).toEqual({ autoPick: false });
  });
});

describe("loadState / saveState", () => {
  test("round-trips and survives a missing directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "router-state-"));
    const file = statePath(dir);
    expect(loadState(file)).toEqual(DEFAULT_STATE);
    saveState(file, { autoPick: false });
    expect(loadState(file)).toEqual({ autoPick: false });
    rmSync(dir, { recursive: true, force: true });
  });

  test("an unreadable path falls back to the default", () => {
    const dir = mkdtempSync(join(tmpdir(), "router-state-"));
    expect(loadState(dir)).toEqual(DEFAULT_STATE);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a failed write reports it and leaves nothing behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "router-state-"));
    // The target is a directory, so the rename cannot land on it.
    expect(saveState(dir, { autoPick: false })).toBe(false);
    expect(existsSync(`${dir}.tmp`)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the toggle is a pure flip", () => {
    expect(toggleAutoPick(DEFAULT_STATE)).toEqual({ autoPick: false });
    expect(toggleAutoPick({ autoPick: false })).toEqual(DEFAULT_STATE);
  });

  test("the combined step hands the store the flipped value and reports a refusal", () => {
    let received: RouterState | undefined;
    const kept = applyToggle(DEFAULT_STATE, (next) => {
      received = next;
      return true;
    });
    expect(received).toEqual({ autoPick: false });
    expect(kept).toEqual({ state: { autoPick: false }, stored: true });

    const lost = applyToggle(DEFAULT_STATE, () => false);
    expect(lost.state).toEqual({ autoPick: false });
    expect(lost.stored).toBe(false);
    expect(lost.notice).toBe("router: could not store auto-pick; this process only");
  });
});
